/** Public executor APIs differ across the supported Harness releases. */
import type { Context } from '@deepseek-ai/cordis'

type LegacyTools = { presentAs(mode: 'native'): () => void }
type Inventory = (scope?: object) => readonly { name: string }[]
type ModernTools = {
  getAll?: Inventory
  schemas?: Inventory
  setRoot?: (registry: unknown) => () => void
  setExecutor?: (executor: unknown) => () => void
}

/** 0.2 exposes schemas, 0.3 exposes the selected root's live definitions. */
export function toolNames(ctx: Context, scope?: object): string[] | undefined {
  const tools = ctx.tools as unknown as ModernTools
  return (tools.schemas ?? tools.getAll)?.call(tools, scope).map(tool => tool.name)
}

export function usesRegistry(ctx: Context): boolean {
  return typeof (ctx.tools as unknown as ModernTools).setRoot === 'function'
}

/** Mount at preset scope, never at Agent scope: 0.2.2 executor disposal leaves
 * an unavailable selection, so a temporary Agent override cannot restore PTC.
 * Switching presets instead restores the host's inherited executor naturally.
 */
export async function installPresetExecutor(ctx: Context, allow?: ReadonlySet<string>): Promise<void> {
  if (typeof (ctx.tools as unknown as Partial<LegacyTools>).presentAs === 'function') return
  const tools = ctx.tools as unknown as ModernTools
  if (usesRegistry(ctx)) {
    const registry = await import('@deepseek-ai/dsh-tool-registry-native')
    registry.apply(ctx, allow ? { allow: [...allow] } : undefined)
    return
  }
  if (typeof tools.setExecutor !== 'function') throw new Error('Unsupported Harness tool executor API')
  // This optional host package exists only in the 0.2.2 runtime.
  const specifier: string = '@deepseek-ai/dsh-tool-executor-native'
  const { NativeToolExecutor } = await import(specifier)
  tools.setExecutor(new NativeToolExecutor(ctx))
}

/** Legacy hosts need a temporary presentation override in addition to restrict.
 * New hosts use the mandatory native executor installed by the preset above.
 */
export function presentNativeTools(ctx: Context): () => void {
  const legacy = ctx.tools as unknown as Partial<LegacyTools>
  if (typeof legacy.presentAs === 'function') return legacy.presentAs('native')
  if (!usesRegistry(ctx) && typeof (ctx.tools as unknown as ModernTools).setExecutor !== 'function') throw new Error('Unsupported Harness tool executor API')
  return () => {}
}
