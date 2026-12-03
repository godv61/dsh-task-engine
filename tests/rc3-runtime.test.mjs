// Installed DSH tool registry, scope and prompt assembly; controlled activation/query lifecycle adapters.
import test from 'node:test'
import { executeTool, installTestExecutor } from '../scripts/fixtures/tool-runtime.mjs'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import ReviewerPolicy from '../lib/reviewer-policy.js'
import { apply as reviewer } from '../lib/reviewer.js'
import { startTaskActivation, reviewerEvents, reviewerProof, ownActivation } from '../lib/subagent-runtime.js'
import { executionCapabilities } from '../lib/execution-plan.js'
import { bindDeliveryIntent, executionPathProblem, installDeliveryAccess } from '../lib/delivery-access.js'
import { installPresetExecutor, presentNativeTools } from '../lib/tool-executor-compat.js'

function tool(name, execute = async () => 'ok') { return defineTool({ name, description: name, parameters: {},
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] }, execute }) }
async function guarded(search = false, announce = true) {
  const root = new Context(); await root.plugin(SystemPrompt); await root.plugin(ToolRuntime); await installTestExecutor(root); await root.plugin(ReviewerPolicy)
  let ctx
  await root.plugin({name:'review-test-owner',inject:['tools','systemPrompt','taskEngineReviewPolicy'],apply(c){ctx=c}})
  ctx.tools.register(tool('subagent_codex')); ctx.tools.register(tool('shell')); ctx.tools.register(tool('write'))
  if (search) { ctx.tools.register(tool('glob')); ctx.tools.register(tool('grep')) }
  const presetKey={}, preset = createScope(ctx, presetKey)
  preset.ctx.tools.register(tool('read')); await reviewer(preset.ctx)
  const agent = { id: 'review-child', session: { header: { cwd: process.cwd() } } }, scope = createScope(preset.ctx, agent, { parent: presetKey })
  agent.ctx=scope.ctx
  scope.ctx.tools.register(tool('structured_output'))
  if (announce) await root.serial(scopeTarget(agent,agent),'agent/created',{agent})
  return { root, ctx, scope, agent, dispose: async () => { await scope.dispose(); await preset.dispose(); await root.fiber.dispose() } }
}

test('the first assembly after joining a reviewer preset records its policy without agent/created', async () => {
  const f = await guarded(true, false)
  try {
    assert.equal(f.ctx.taskEngineReviewPolicy.proof(f.agent.id), undefined)
    await f.ctx.systemPrompt.assemble({scope:f.agent})
    assert.deepEqual(reviewerProof(f.ctx,f.agent.id,true).tools.sort(),['glob','grep','read','structured_output'])
  } finally { await f.dispose() }
})

test('unknown executor APIs fail closed and legacy presentation still has an exact disposer', async () => {
  assert.throws(()=>presentNativeTools({tools:{}}),/Unsupported Harness/)
  await assert.rejects(installPresetExecutor({tools:{}}),/Unsupported Harness/)
  let mounted=0,disposed=0
  const ctx={tools:{presentAs(mode){assert.equal(mode,'native');mounted++;return()=>disposed++}}}
  await installPresetExecutor(ctx)
  const undo=presentNativeTools(ctx);undo()
  assert.equal(mounted,1);assert.equal(disposed,1)
})

test('an allowed read cannot use a nested invocation to bypass the reviewer guard', async () => {
  const f=await guarded();let writes=0
  try {
    f.scope.ctx.tools.register(tool('unexpected_write',async()=>{writes++;return 'bad'}))
    f.scope.ctx.tools.register(tool('read',async(_args,exec)=>{
      const result=await executeTool(f.ctx,{name:'unexpected_write',arguments:{},agent:exec.agent,
        signal:exec.signal,callId:'nested-write',parent:exec})
      assert.equal(result.isError,true)
      return 'nested write denied'
    }))
    const result=await executeTool(f.ctx,{name:'read',arguments:{},agent:f.agent,signal:new AbortController().signal,callId:'outer-read'})
    assert.equal(result.isError,false);assert.equal(writes,0)
  } finally { await f.dispose() }
})
test('reviewer preset hides inherited global tools while leaving parent tools intact', async () => {
  const f = await guarded()
  try {
    assert.deepEqual(f.ctx.tools.schemas(f.agent).map(t => t.name).sort(), ['read', 'structured_output'])
    assert.ok(f.ctx.tools.schemas().some(t => t.name === 'subagent_codex'))
    const sibling = { id: 'parent-agent', session: { header: { cwd: process.cwd() } } }
    const siblingScope = createScope(f.ctx, sibling)
    sibling.ctx = siblingScope.ctx
    try {
      await f.root.serial(scopeTarget(sibling, sibling), 'agent/created', { agent: sibling })
      await f.ctx.systemPrompt.assemble({ scope: sibling })
      assert.ok(f.ctx.tools.schemas(sibling).some(t => t.name === 'write'))
      assert.equal(f.ctx.taskEngineReviewPolicy.proof(sibling.id), undefined)
    } finally { await siblingScope.dispose() }
    await f.ctx.systemPrompt.assemble({ scope: f.agent })
    assert.deepEqual(reviewerProof(f.ctx, f.agent.id, true).tools.sort(), ['read', 'structured_output'])
    const out = await executeTool(f.ctx,{ name: 'read', arguments: {}, agent: f.agent, signal: new AbortController().signal, callId: 'read' })
    assert.equal(out.isError, false)
  } finally { await f.dispose() }
})
test('reviewer blocks newly registered local mutation tools and refuses a contaminated prompt', async () => {
  const f = await guarded(); let mutated = false
  try {
    f.scope.ctx.tools.register(tool('unexpected_write', async () => { mutated = true; return 'bad' }))
    const out = await executeTool(f.ctx,{ name: 'unexpected_write', arguments: {}, agent: f.agent, signal: new AbortController().signal, callId: 'bad' })
    assert.equal(out.isError, true); assert.equal(mutated, false)
    await assert.rejects(f.ctx.systemPrompt.assemble({ scope: f.agent }), /invalid reviewer tool policy/)
    assert.throws(() => reviewerProof(f.ctx, f.agent.id, true), /policy is missing or invalid/)
  } finally { await f.dispose() }
})

test('read-only reviewer can discover actual paths with native glob/grep and still cannot execute a command', async () => {
  const f = await guarded(true)
  try {
    await f.ctx.systemPrompt.assemble({ scope: f.agent })
    assert.deepEqual(f.ctx.tools.schemas(f.agent).map(t => t.name).sort(), ['glob','grep','read','structured_output'])
    const invoke = name => executeTool(f.ctx,{name,arguments:{},agent:f.agent,signal:new AbortController().signal,callId:name})
    assert.equal((await invoke('grep')).isError,false)
    assert.equal((await invoke('glob')).isError,false)
    assert.equal((await invoke('shell')).isError,true)
    assert.ok(reviewerProof(f.ctx,f.agent.id,true).tools.includes('grep'))
  } finally { await f.dispose() }
})

test('the actual declarative eng preset uses the same delivery-intent guidance as the canonical persona', () => {
  const persona=readFileSync(new URL('../preset/persona.md',import.meta.url),'utf8').replaceAll('\r\n','\n').trim()
  const patch=readFileSync(new URL('../cordis.patch.yml',import.meta.url),'utf8').replaceAll('\r\n','\n')
  const anchor=patch.indexOf('              prefix: |-\n')
  assert.ok(anchor>=0)
  const start=anchor+'              prefix: |-\n'.length
  const end=patch.indexOf('          - id: agent-instructions',start)
  assert.ok(start>0&&end>start)
  const actual=patch.slice(start,end).split('\n').map(line=>line.startsWith('                ')?line.slice(16):line).join('\n').trim()
  assert.equal(actual,persona)
  assert.match(actual,/intent=analysis/);assert.match(actual,/delegation_benefit/)
  assert.doesNotMatch(actual,/\{\{cwd\}\}/)
})
for (const named of [false, true]) test(`${named ? 'named' : 'legacy'} activation preserves parent, schema, reserved id and lifecycle options`, async () => {
  const signal=new AbortController().signal, parent={id:'parent'}, schema={type:'object',properties:{}}
  const request={parent,cwd:process.cwd(),agentPreset:'task-engine-review',maxDepth:1,outputSchema:schema,prompt:[{type:'text',text:'question'}]}
  const handle={childId:'stable-session-id',...(named?{name:'agent-1'}:{}),messageId:'accepted-message',
    result:Promise.resolve({stopReason:'completed',output:[]}),dispose:async()=>{}}
  let calls=0
  const runtime={...(named?{namesOf(){throw new Error('feature probe must not call namesOf')}}:{}),async startActivation(spec){
    assert.equal(this,runtime);calls++
    assert.equal(spec.provider,'spawn');assert.equal(spec.signal,signal);assert.equal(spec.childId,'reserved-child');assert.equal(spec.delivery,'caller')
    if(named){assert.equal(spec.request,undefined);for(const key of Object.keys(request))assert.equal(spec[key],request[key])}
    else{assert.equal(spec.parent,undefined);assert.deepEqual(spec.request,request)}
    return handle
  }}
  const run=await startTaskActivation(runtime,{provider:'spawn',label:'test',childId:'reserved-child',delivery:'caller',signal,...request})
  assert.equal(run,handle);assert.equal(calls,1)
  const owned=ownActivation(run,signal)
  assert.equal(owned.childId,'stable-session-id');assert.equal(owned.messageId,'accepted-message');assert.equal(owned.name,named?'agent-1':undefined)
  assert.equal(await owned.result,await handle.result);await owned.dispose()
})

test('failed named startup is not retried using a different contract', async () => {
  let calls=0
  const failure=new Error('start failed after admission')
  const runtime={namesOf(){},async startActivation(){calls++;throw failure}}
  await assert.rejects(startTaskActivation(runtime,{provider:'spawn',label:'test',parent:{id:'p'},prompt:[],signal:new AbortController().signal,delivery:'caller'}),error=>error===failure)
  assert.equal(calls,1)
})

test('activation cancellation after publication disposes that exact activation once', async () => {
  const controller = new AbortController(); let disposed = 0
  const run = ownActivation({ childId: 'child', result: new Promise(() => {}), dispose: async () => { disposed++ } }, controller.signal)
  controller.abort(); await assert.rejects(run.result, /parent cancelled/); await run.dispose(); await run.dispose()
  assert.equal(disposed, 1)
})

test('analysis hides inherited command tools, blocks execution, and restores the implementation surface per agent', async () => {
  const root=new Context();await root.plugin(SystemPrompt);await root.plugin(ToolRuntime); await installTestExecutor(root)
  let ctx
  await root.plugin({name:'delivery-test-owner',inject:['tools','systemPrompt'],apply(c){ctx=c}})
  let writes=0
  for(const name of ['read','glob','grep','shell','subagent'])ctx.tools.register(tool(name,async()=>{if(name==='shell')writes++;return 'ok'}))
  const agent={id:'analysis-parent',session:{id:'analysis-parent',header:{cwd:process.cwd()}}},scope=createScope(ctx,agent)
  agent.ctx=scope.ctx;installDeliveryAccess(scope.ctx,async()=>undefined)
  let delegated = 0
  for (const name of ['spawn_teammate', 'send_message']) scope.ctx.tools.register(tool(name, async () => { delegated++; return 'sent' }))
  scope.ctx.tools.register(tool('list_agents'))
  try{
    bindDeliveryIntent(agent,'pending')
    assert.ok(!ctx.tools.schemas(agent).some(t => t.name === 'read' || t.name === 'shell'))
    assert.equal(executionPathProblem(scope.ctx, agent, 'implementation', { needsCommit: true }), undefined)
    bindDeliveryIntent(agent,'analysis')
    assert.ok(ctx.tools.schemas(agent).some(t => t.name === 'list_agents'))
    assert.ok(!ctx.tools.schemas(agent).some(t => t.name === 'shell'))
    assert.ok(ctx.tools.schemas().some(t=>t.name==='shell'))
    const invoke=name=>executeTool(ctx,{name,arguments:{},agent,signal:new AbortController().signal,callId:name})
    assert.equal((await invoke('shell')).isError,true);assert.equal(writes,0)
    bindDeliveryIntent(agent,'implementation');assert.ok(ctx.tools.schemas(agent).some(t=>t.name==='shell'))
    assert.equal((await invoke('shell')).isError,false);assert.equal(writes,1)
    assert.equal((await invoke('subagent')).isError,true)
    for (const name of ['spawn_teammate', 'send_message']) {
      assert.ok(ctx.tools.schemas(agent).some(t => t.name === name))
      assert.equal((await invoke(name)).isError, true)
    }
    assert.equal(delegated, 0)
    assert.equal((await invoke('list_agents')).isError, false)
  }finally{await scope.dispose();await root.fiber.dispose()}
})
test('activation cleanup failure is retained for the final owner and successful completion preserves native structured output', async () => {
  const controller = new AbortController()
  const failed = ownActivation({ childId: 'child', result: new Promise(() => {}), dispose: async () => { throw new Error('cleanup failure') } }, controller.signal)
  controller.abort(); await assert.rejects(failed.result, /cleanup failure/); await assert.rejects(failed.dispose(), /cleanup failure/)
  let disposed = 0
  const output = { stopReason: 'completed', output: [], structured: { spec: 'pass' } }
  const finished = ownActivation({ childId: 'another', result: Promise.resolve(output), dispose: async () => { disposed++ } }, new AbortController().signal)
  assert.equal(await finished.result, output); await finished.dispose(); assert.equal(disposed, 1)
})
test('review evidence reads the exact child observation and always releases its lease', async () => {
  let disposed = 0, id = 'child'
  const ctx = { get: () => ({ observeSession: async requested => { assert.equal(requested, 'child'); return { header: { id }, events: [{ type: 'tool/result', data: {} }], [Symbol.dispose]() { disposed++ } } } }) }
  assert.equal((await reviewerEvents(ctx, 'child', new AbortController().signal)).length, 1); assert.equal(disposed, 1)
  id = 'wrong-child'; await assert.rejects(reviewerEvents(ctx, 'child', new AbortController().signal), /another child/); assert.equal(disposed, 2)
})
test('rc.3 detection requires managed activation and a reviewer preset/query seam; old start is not accepted', () => {
  const provider = name => ({ inheritsParentContext: name === 'fork', capabilities: { depthLimit: true, agentPreset: true } })
  const services = { subagents: { getProvider: provider, startActivation() {} }, sessionQuery: {}, taskEngineReviewPolicy: { preset: 'task-engine-review' } }
  const ctx = { get: name => services[name] }
  assert.deepEqual(executionCapabilities(ctx, true), { spawn: true, fork: true, reviewer: true })
  delete services.sessionQuery; assert.equal(executionCapabilities(ctx, true).reviewer, false)
  services.subagents = { getProvider: provider, start() {} }; assert.deepEqual(executionCapabilities(ctx, true), { spawn: false, fork: false, reviewer: false })
})
test('shipped preset removes removed rc.2 options and declares the guarded read-only reviewer', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(patch, /\{\{cwd\}\}|backgroundMode:|enableRunInBackground:|toolFilter:/)
  assert.match(patch, /id: task-engine-review/); assert.match(patch, /write: false/); assert.match(patch, /edit: false/)
  assert.match(patch, /@godv61\/dsh-task-engine\/reviewer/)
  const investigator=patch.slice(patch.indexOf('id: preset-task-engine-review'))
  assert.match(investigator,/dsh-tool-fs-search/)
  for(const id of ['tool-subagent','tool-subagent-fork','tool-workflow']) {
    assert.match(patch,new RegExp(`- id: ${id}\\r?\\n\\s+disabled: true`),id)
  }
})
