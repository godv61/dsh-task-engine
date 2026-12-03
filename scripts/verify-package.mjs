/** Verify the same tarball a consumer installs. Run from the source checkout. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const sourceRoot = resolve(import.meta.dirname, '..')
const npm = process.env.npm_execpath
assert.ok(npm, 'Run through npm run verify:package')
const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'dsh-pkg-verify-'))
const timeout = 300_000

function node(args, cwd) {
  return execFileSync(process.execPath, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, stdio: 'pipe' })
}

try {
  const [artifact] = JSON.parse(node([npm, 'pack', '--json', '--pack-destination', temp], sourceRoot))
  const listing = new Set(artifact.files.map(file => file.path))
  const manifest = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'))
  for (const path of [
    'hooks/commit-msg', 'lib/client.js', 'lib/client.d.ts',
    'preset/persona.md', 'README.md', ...Object.values(manifest.bin),
  ]) assert.ok(listing.has(path), 'Missing package file: ' + path)
  for (const entry of Object.values(manifest.exports)) {
    for (const path of typeof entry === 'string' ? [entry] : Object.values(entry))
      assert.ok(listing.has(path.slice(2)), 'Missing public export: ' + path)
  }
  const bundledSkills = ['architecture-design', 'code-development', 'code-review', 'eng-delivery',
    'requirements-analysis', 'task-orchestration', 'test-validation']
  assert.deepEqual([...listing].filter(path => /^skills\/[^/]+\/SKILL\.md$/u.test(path)).sort(),
    bundledSkills.map(name => 'skills/' + name + '/SKILL.md'))
  assert.deepEqual([...listing].filter(path => path.startsWith('docs/')).sort(), ['docs/development.md', 'docs/manual.html'])
  assert.ok(![...listing].some(path => /^(?:tests\/|scripts\/|src\/|rules\/|build-|\.[^/]+\.mjs$)/u.test(path)),
    'Runtime package must exclude tests, verification scripts, source, build scripts and project rules')
  console.log('Tarball contents verified: %d files, %d packed bytes, %d unpacked bytes',
    artifact.entryCount, artifact.size, artifact.unpackedSize)

  writeFileSync(join(temp, 'package.json'), JSON.stringify({ name: 'package-probe', private: true, type: 'module' }))
  const nativeVersion = manifest.devDependencies['@deepseek-ai/dsh-tool-executor-native']
  console.log('Installing the tarball into a clean consumer directory')
  node([npm, 'install', join(temp, artifact.filename),
    '@deepseek-ai/dsh-tool-executor-native@' + nativeVersion, '--prefer-offline', '--no-audit', '--no-fund'], temp)
  const installed = join(temp, 'node_modules', ...manifest.name.split('/'))

  writeFileSync(join(temp, 'probe.mjs'), [
    "import assert from 'node:assert/strict'",
    "await import('@godv61/dsh-task-engine')",
    "await import('@godv61/dsh-task-engine/agent')",
    "await import('@godv61/dsh-task-engine/worker')",
    "await import('@godv61/dsh-task-engine/reviewer')",
    'let registration',
    'globalThis.window = { __ModuleLoader__: { load(value) { registration = value } } }',
    "await import('@godv61/dsh-task-engine/client')",
    "assert.equal(registration?.id, '@godv61/dsh-task-engine')",
  ].join('\n'))
  node(['probe.mjs'], temp)
  node(['--check', manifest.bin['dsh-task-engine-enable']], installed)
  console.log('Installed exports, browser registration and CLI syntax verified')

  // Apply the repository's existing black-box suite to the temporary installed
  // contents. The tarball listing above is checked before adding any test files.
  const smoke = ['resource', 'workflow', 'hook', 'preset', 'adaptive', 'gradle-report', 'execution-policy',
    'boundary-fixes', 'repair', 'init-repository', 'init-progress', 'rc3-runtime', 'delivery-kernel',
    'evidence-hardening', 'skill-loading', 'requirements', 'task-workspace', 'file-scope'].map(name => 'tests/' + name + '.test.mjs')
  for (const path of ['tests/p0.mjs', ...smoke, 'tests/fixtures/confirmed-requirement.mjs', 'scripts/fixtures/tool-runtime.mjs']) {
    const destination = join(installed, path)
    mkdirSync(resolve(destination, '..'), { recursive: true })
    copyFileSync(join(sourceRoot, path), destination)
  }
  const p0 = node(['tests/p0.mjs'], installed)
  console.log(p0.trim().split('\n').at(-1))
  const regression = node(['--test', '--test-reporter=tap', ...smoke], installed)
  console.log(regression.trim().split('\n').filter(line => /^# (tests|pass|fail|skipped) /u.test(line)).join('\n'))
  console.log('Package black-box verification passed')
} catch (error) {
  const output = String(error.stdout || error.stderr || '').trim()
  const lines = output.split(/\r?\n/u)
  const failures = lines.flatMap((line, index) => /^not ok /u.test(line) ? lines.slice(index, index + 32) : [])
  if (output) console.error((failures.length ? failures : lines.slice(-80)).join('\n'))
  throw error
} finally {
  rmSync(temp, { recursive: true, force: true })
}
