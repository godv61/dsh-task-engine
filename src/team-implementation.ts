import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import { startTaskActivation } from './subagent-runtime.ts'
import type { ItemDispatch, TaskItem, TaskState } from './engine.ts'
import { loadTask, writeTask } from './task-store.ts'
import { executionPlanKey } from './execution-plan.ts'
import { requirementConfirmed, taskExecutionProblem } from './requirements.ts'
import { requirementDocumentProblem } from './requirement-commands.ts'
import { attachTeamReceipt, ownedTeamWork, releaseTeamWork, reserveTeamWork, syncTeamBoard, TEAM_WORKER_PRESET, teamFileKey, teamsEnabled } from './team-delivery.ts'

type WriteMode = Parameters<typeof writeTask>[3]

export function activeDispatch(dispatch: { status?: string } | undefined): boolean {
  return dispatch?.status === 'starting' || dispatch?.status === 'running'
}

export function assertTeamImplementationScope(state: TaskState, item: TaskItem, cwd: string | undefined): void {
  const plan = item.execution_plan
  if (!plan || plan.mode !== 'spawn' || plan.boundary !== 'independent' || !plan.delegation_benefit || plan.changes?.length)
    throw new Error('团队实施需要独立范围、有明确委派收益且仅创建或编辑文件的 spawn 计划。请重排计划，或在所有成员结束后由 Lead 直接实施。')
  const root = state.root ?? cwd!
  const currentFiles = new Set(plan.files.map(file => teamFileKey(root, file)))
  for (const other of state.items) {
    if (other === item || (other.status !== 'doing' && !activeDispatch(other.dispatch))) continue
    if (!other.dispatch?.team || !other.execution_plan || other.execution_plan.files.some(file => currentFiles.has(teamFileKey(root, file))))
      throw new Error(`实施项 ${item.id} 与 ${other.id} 冲突，后者是正在处理的直接实施项或包含重叠文件。请先完成或收取 ${other.id}。`)
  }
}

/** Advise on the live round, not just the persisted "running" label. */
function pendingTeamAction(state: TaskState, parent: Agent) {
  const pending = state.items.flatMap(item => {
    const dispatch = item.dispatch
    if (!dispatch?.team || !dispatch.run_id || dispatch.parent_session !== parent.id || !activeDispatch(dispatch)) return []
    return [{ item_id: item.id, run: ownedTeamWork(parent, state.id, item.id, dispatch.run_id) }]
  })
  if (!pending.length) return {}
  const pending_items = pending.map(({ item_id }) => item_id)
  const ready = pending.find(({ run }) => run?.outcome)
  const lost = pending.find(({ run }) => !run)
  const collect = (operation: 'team_collect' | 'recover_dispatch', item_id: string) =>
    ({ tool: 'dev_task', arguments: { operation, task_id: state.id, item_id } })
  if (ready) return { pending_items, next_call: collect('team_collect', ready.item_id),
    next_action: `实施项 ${ready.item_id} 已结束。请收取，再处理其他待收取实施项。` }
  if (lost) return { pending_items, next_call: collect('recover_dispatch', lost.item_id),
    next_action: `实施项 ${lost.item_id} 缺少本进程的执行证明。请核对宿主状态并恢复执行记录。` }
  return { pending_items, next_call: { tool: 'wait_agent', arguments: {} },
    next_action: '可先派发文件范围独立的实施项，或用 wait_agent 等候。收到结束通知后用 team_collect 收取对应实施项。收齐后再验证和验收。' }
}

export async function startTeamImplementation(input: {
  ctx: Context; parent: Agent; state: TaskState; item: TaskItem; dispatch: ItemDispatch;
  cwd: string | undefined; mode: WriteMode; prompt: string; signal: AbortSignal; reuse: string | undefined
}): Promise<string> {
  const { ctx, parent, state, item, dispatch, cwd, mode, prompt, signal, reuse } = input
  const host = ctx.get('subagents') as (Context['subagents'] & {
    rootOf?: (agent: Agent) => Agent
    namesOf?: unknown
  }) | undefined
  const plan = item.execution_plan!
  if (host?.rootOf?.(parent) !== parent || state.delivery?.parent_session !== parent.id)
    throw new Error('团队派发需要登记该任务的原始 Lead 会话。')
  if (!teamsEnabled(ctx, parent) || !host?.sendMessage || typeof host.namesOf !== 'function' || !host.getProvider('spawn')?.capabilities.agentPreset)
    throw new Error('团队执行需要开启 DSH Agent Teams、原生消息及支持独立预设的 spawn 后端。')
  const child = SessionId(reuse ?? randomUUID())
  const root = state.root ?? cwd!
  const key = executionPlanKey(plan)
  const validate = async (): Promise<boolean> => {
    const current = await loadTask(ctx.fs, state.id, cwd)
    const candidate = current.items.find(entry => entry.id === item.id)
    const flow = current.flow?.config
    const target = candidate?.dispatch
    return !current.completed && !taskExecutionProblem(current) && current.stage === state.stage
      && current.root === state.root && !!flow && requirementConfirmed(current, flow)
      && !await requirementDocumentProblem(ctx.fs, current, cwd)
      && target?.run_id === child && target.at === dispatch.at && activeDispatch(target)
      && plan.files.every(file => current.files.includes(file))
      && !!candidate?.execution_plan && executionPlanKey(candidate.execution_plan) === key
  }
  const run = reserveTeamWork(parent, state.id, item.id, child, root, plan.files, validate)
  dispatch.team = {}
  dispatch.run_id = child
  dispatch.status = 'starting'
  let reserved = false
  try {
    await writeTask(ctx.fs, state, cwd, mode)
    reserved = true
    await syncTeamBoard(ctx, parent, state.id, item.id, item.title, plan.files, dispatch)
    if (dispatch.team.board_problem) throw new Error(dispatch.team.board_problem)
    const content = [{ type: 'text' as const, text: prompt }]
    let message: string | undefined
    if (reuse) {
      const previous = item.dispatch_history?.at(-1)
      dispatch.team.member = previous?.team?.member ?? child
      message = await host.sendMessage(parent, child, content, { signal })
    } else {
      const activation = await startTaskActivation(host, { provider: 'spawn', childId: child, agentPreset: TEAM_WORKER_PRESET,
        label: state.id + '/' + item.id, parent, cwd: root, prompt: content, maxDepth: 3, signal, delivery: 'parent' })
      dispatch.team.member = activation.name ?? child
      message = activation.messageId
    }
    if (!message || !run.activation) throw new Error('DSH 已接收消息，但未观察到对应原生执行；关闭本轮文件权限并使用 recover_dispatch。')
    dispatch.status = 'running'
    dispatch.team.activation_id = run.activation
    dispatch.team.message_id = message
    await syncTeamBoard(ctx, parent, state.id, item.id, item.title, plan.files, dispatch)
    await writeTask(ctx.fs, state, cwd, mode)
    attachTeamReceipt(run, dispatch, message)
  } catch (error) {
    run.admission.resolve(undefined)
    if (!reserved) { releaseTeamWork(run); throw error }
    const message = error instanceof Error ? error.message : String(error)
    if (run.activation) throw new Error('团队派发未能提交完整回执。请 wait_agent 后用 recover_dispatch：' + message)
    dispatch.status = 'failed'
    dispatch.error = message
    dispatch.finished_at = new Date().toISOString()
    item.status = 'todo'
    releaseTeamWork(run)
    await syncTeamBoard(ctx, parent, state.id, item.id, item.title, plan.files, dispatch)
    await writeTask(ctx.fs, state, cwd, mode)
    throw new Error('团队派发失败：' + message)
  }
  return JSON.stringify({ item_id: item.id, dispatch, ...pendingTeamAction(state, parent) })
}

export async function manageTeamImplementation(input: {
  ctx: Context; parent: Agent | undefined; state: TaskState; item: TaskItem; cwd: string | undefined; mode: WriteMode;
  operation: 'team_collect' | 'team_cancel'; signal: AbortSignal
}): Promise<string> {
  const { ctx, parent, state, item, cwd, mode, operation, signal } = input
  const dispatch = item.dispatch
  if (!dispatch?.team || !dispatch.run_id || !parent || dispatch.parent_session !== parent.id)
    throw new Error('此操作需要该实施轮次的原始 Lead 会话和团队执行记录。')
  const run = ownedTeamWork(parent, state.id, item.id, dispatch.run_id)
  if (operation === 'team_cancel') {
    if (!activeDispatch(dispatch) || run?.outcome) throw new Error('该轮已结束；用 team_collect 收取状态。')
    if (!run) throw new Error('当前进程缺少该轮执行证明；请从宿主停止该成员并运行 recover_dispatch。')
    if (!run.cancelled) {
      const host = ctx.get('subagents')
      if (!host?.interrupt) throw new Error('DSH 中断服务不可用，请从宿主停止该成员。')
      host.interrupt(run.child, { kind: 'ancestor', agent: parent })
      run.cancelled = true
    }
    dispatch.team.cancelled = true
    await writeTask(ctx.fs, state, cwd, mode)
    return JSON.stringify({ item_id: item.id, cancel_requested: true, ...pendingTeamAction(state, parent) })
  }
  if (activeDispatch(dispatch)) {
    if (!run) throw new Error('当前进程缺少该轮执行证明；用 recover_dispatch 核实宿主活动并恢复为可重试状态。')
    if (!run.outcome) return JSON.stringify({ item_id: item.id, dispatch, ...pendingTeamAction(state, parent) })
    const valid = await run.validate().catch(() => false)
    const accepted = !!dispatch.team.message_id && !!run.authorizedTurn && !!dispatch.team.activation_id
      && dispatch.team.activation_id === run.outcome.runId && !run.cancelled && !run.unexpectedInput && valid
    dispatch.status = accepted && run.outcome.stopReason === 'completed' ? 'completed' : 'failed'
    dispatch.finished_at = new Date().toISOString()
    dispatch.output = run.outcome.lastAssistantMessage?.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').slice(0, 24_000) ?? ''
    if (dispatch.status === 'failed') {
      item.status = 'todo'
      dispatch.error = run.cancelled ? '团队执行已取消。' : !accepted ? '本轮授权、消息或需求版本未能核实。' : run.outcome.stopReason
    }
  }
  signal.throwIfAborted()
  await syncTeamBoard(ctx, parent, state.id, item.id, item.title, item.execution_plan?.files ?? [], dispatch)
  await writeTask(ctx.fs, state, cwd, mode)
  if (run) releaseTeamWork(run)
  return JSON.stringify({ item_id: item.id, dispatch,
    next_action: item.status === 'done' ? '实施项已验收。' : dispatch.status === 'completed'
      ? 'Lead 检查交付，使用现有有效测试回执或执行 verify，按计划审核后用 accept_item 验收。'
      : '检查遗留工作树改动后，用 team_resume 提供 team_message 复用成员，或用 dispatch 新派发。',
    ...pendingTeamAction(state, parent) })
}
