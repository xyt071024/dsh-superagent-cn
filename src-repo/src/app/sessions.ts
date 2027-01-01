/** Lifecycle, prompt/tool/skill decoration, message delivery, and budget retry tracking for orchestrator and worker DSH sessions. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { MessageId } from '@deepseek-ai/dsh-llm'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { dirname } from 'node:path'
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { mandateInstructions, resolvePresetService, ticketOfSession, validSessionId } from '../executor/dsh.ts'
import type { HealthEntry } from '../infra/health.ts'
import { AgentDelivery, messageId } from './delivery.ts'
import type { Effects } from './effects.ts'
import type { Variable } from './execution-environment.ts'
import { RetryHealth } from './retry-health.ts'
import { initializeRoleModel } from './role-models.ts'
import { configuredSlotModel, modelFor, normalizeRoutingOverrides, reserveSessionSlot } from './routing.ts'
import { bundledSkills, operationalSkills } from './skill-files.ts'
import { SKILL_PREFIX, type PromptVersion, type Prompts } from './prompts.ts'
import type { Store } from './store.ts'
import type { RoleModel, Settings } from '../policy.ts'
import type { UsageMeter } from './usage.ts'
import { KV } from '../kv.ts'
import type { RegisterTool, Tool } from './tools/tool.ts'
import type { SessionArchiveJanitor } from './session-archive.ts'

/** Host dependencies used by `Sessions`. */
export interface SessionsHost {
  /** DSH Cordis context: sessions, agents, persistence, and their events. */
  readonly context: Context
  readonly store: Pick<Store, 'tickets' | 'settings' | 'get' | 'set' | 'keys'> & Partial<Pick<Store, 'delete'>>
  readonly prompts: Pick<Prompts, 'current' | 'version' | 'compose' | 'skills'>
  readonly effects: Pick<Effects, 'enqueue' | 'handle' | 'idle' | 'pending'>
  /** The `models` health entry, which reports managed sessions waiting on a model-budget retry. */
  readonly health: HealthEntry
  readonly masterId: string
  readonly lifetime: AbortSignal
  /** Daily token accounting, shared with the pass loop that refuses new work past the operator's limit. */
  readonly usage: UsageMeter
  closing(): boolean
  /** Execution environment variables for `ticket`, rendered into its worker's system prompt. */
  environment(ticket: Ticket): Variable[]
  /** Tools to register on the main Session (`ticket === undefined`) or on `ticket`'s worker Session. */
  tools(agent: Agent, ticket?: Ticket): Tool[]
  /** 独立分工对话（M07）挂载的专用汇报与读取工具。 */
  divisionTools?(agent: Agent, taskId: string, divisionId: string): Tool[]
  /** 在请求边界记录分工对话实际调用的模型与思考等级。 */
  observeModelCall?(sessionId: string, call: { provider?: string; model?: string; reasoningEffort?: string }): void
}

/**
 * What Sessions registered for an agent it decorated: the releases of its prompt section, tools and skill scope, the scope
 * its skills are registered in, and the skills of one prompt revision; for a worker's subagent, only its tool limits.
 */
interface SessionBinding {
  disposers: (() => void)[]
  scope?: Context
  skills?: { revision: number; dispose: () => void }
  plainChat?: boolean
  subagent?: true
  master?: true
  division?: { taskId: string; divisionId: string }
}

/** The agent presets Executor Sessions and the main Session are created with, which the bundle's patch defines. */
export const WORKER_PRESET = 'dsh-superagent-worker', ROUTER_PRESET = 'dsh-superagent-router'
declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's agent preset registry selected `agentPreset` for a Session. */
    'agent-preset/selected'(sessionId: string, agentPreset: string): void
  }
}
/**
 * The DSH tools an Executor Session works with: files, search, the shell and its jobs, the web, skills, its todo list,
 * subagents, and the tools that let a general agent finish a general job — asking a person, presenting a result,
 * scheduling follow-up work, and installing the plugin it needs.
 *
 * It still gets no tool that asks or shows a person something outside its own Session, changes the profile behind the
 * operator's back, schedules work that outlives the ticket, starts goals, or starts and messages other Sessions: those
 * stay with the main Session, which is what the operator watches. What it does get is every capability an ordinary
 * DSH agent has, because a worker that can only edit code is not the agent this deployment promises.
 */
const WORK_TOOLS = ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search',
  'web_fetch', 'skill', 'todo_write', 'subagent', 'list_subagent_models', 'send_message', 'list_agents', 'interrupt_agent',
  // Agent Teams. `WORK_TOOLS` is an allow-list, and `restrict` drops every tool it does not name — so enabling the Team
  // plugin in the preset is not enough on its own: without these names the team tools exist in the host and are stripped
  // from the worker before it ever sees them. That is the second half of why a worker never split work across sessions.
  'spawn_teammate', 'wait_agent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  // Delegation the preset already declares. `cordis.patch.yml` registers `tool-subagent-fork` (as `subagent_fork`) and
  // `workflow-ptc`, but a name missing from this list is stripped by `restrict` before the worker ever sees it — the
  // plugin is loaded, the tool exists in the host, and the worker still cannot call it. Both are named here.
  'subagent_fork',
  // A general agent installs what it needs instead of reporting the work as impossible.
  'plugin_manager', 'ask_user_question', 'present', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
/** What a subagent of a worker may use: look, read, run, and search — never write, and never open more members. */
const SUBAGENT_TOOLS = ['read', 'read_image', 'glob', 'grep', 'bash', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'skill']
/** 交互式协调聊天（isChatCoord）保留用户自装全局/MCP/记忆工具，仅屏蔽不应开放给协调器的内置宿主控制工具。 */
const CHAT_EXCLUDED_BUILTINS = new Set([
  'subagent', 'subagent_fork', 'list_subagent_models', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'send_message', 'list_agents', 'interrupt_agent',
  'plan_mode', 'enter_plan_mode', 'exit_plan_mode', 'ask_user_question', 'present',
  'plugin_manager', 'plugin_market', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'goal_create', 'goal_list', 'goal_update', 'workflow_run', 'run_code',
])
/** The main Session's tools an ordinary chat with auto-division keeps: the ones that split, message and read divisions. */
const CHAT_COORDINATOR_TOOLS = new Set(['orchestrator_dispatch', 'orchestrator_division_send', 'orchestrator_division_status'])
const CHAT_SHORT_ALIAS_TOOLS = new Set(['task_split', 'task_send', 'task_status', 'task_list'])
/** 独立分工对话（division）保留工作工具与分工协作工具，屏蔽无关宿主控制工具。 */
const DIVISION_EXCLUDED_BUILTINS = new Set([
  'plan_mode', 'enter_plan_mode', 'exit_plan_mode', 'plugin_market', 'plugin_manager',
  'goal_create', 'goal_list', 'goal_update', 'workflow_run', 'run_code',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'subagent', 'subagent_fork', 'list_subagent_models', 'spawn_teammate', 'wait_agent',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'send_message', 'list_agents', 'interrupt_agent',
  'ask_user_question', 'present', 'orchestrator_dispatch',
])

function allowWithProfileTools(agent: Agent, parent: ReturnType<typeof scopeParentOf>, basePool: readonly string[], excludedBuiltins: ReadonlySet<string>): string[] {
  const toolsApi = agent.ctx.tools as unknown as {
    get(name: string, scope?: unknown): unknown
    view?: (scope?: unknown) => { restrictableNames?: Iterable<string> } | undefined
  }
  if (typeof toolsApi.view === 'function') {
    const scope = scopeOf(agent.ctx) ?? agent
    const restrictable = toolsApi.view(scope)?.restrictableNames
    if (restrictable) {
      // A real allow-list: `basePool` plus only a narrow set of user-extension capabilities a worker or coordinator
      // genuinely benefits from (long-term memory lookup and extra web search). Profile plugins such as Douyin, Bilibili,
      // game launchers, meme stickers and finance tools are NOT part of a coding/work session's tool surface — they used
      // to inflate the schema to ~190 KB and hundreds of tool names on every step.
      const EXTENSION_ALLOW_PREFIXES = ['memory_read', 'memory_search', 'memory_remember', 'session_search', 'web_search', 'mcp']
      const allowed = new Set<string>()
      const restrictableSet = new Set(restrictable)
      for (const name of basePool) {
        if (restrictableSet.has(name) && !excludedBuiltins.has(name)) allowed.add(name)
      }
      for (const name of restrictableSet) {
        if (!excludedBuiltins.has(name) && EXTENSION_ALLOW_PREFIXES.some(prefix => name === prefix || name.startsWith(prefix + '_'))) allowed.add(name)
      }
      return [...allowed]
    }
  }
  return basePool.filter(name => toolsApi.get(name, parent) ?? toolsApi.get(name))
}
/**
 * What the main Session may use: enough to read, look at an image, run a command and manage its jobs.
 *
 * It routes and talks to people; it does not edit a ticket's files (that is the worker's job under its own write scope),
 * does not search the web on its own account, and cannot start work outside the tickets it was given.
 */
const MAIN_TOOLS = ['skill', 'bash', 'read', 'read_image', 'job_output', 'job_list', 'job_kill']
/** What the main Session is told when it would wait: what it waits for comes to it, and a waiting step holds back the next. */
const NO_WAIT = 'Reports, follow_up notices, new candidates and a background job\'s end with its output arrive by themselves as messages; '
  + 'end the turn instead of waiting for them.'
/** What a main Session under `standard` is told when its command would wait the shell's default. */
const DEFAULT_WAIT = 'This shell waits up to 60 seconds by default: pass timeoutMs of at most 30000, or run_in_background, '
  + 'as a waiting step holds back new candidates.'
/** `sleep` / PowerShell `Start-Sleep` at a command position: the start, after ; & | ( { ! ` or a newline, or after a keyword or wrapper. */
const SLEEP = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?(?:sleep|start-sleep)\b/i
/**
 * The main Session's guard: it refuses a bash/pwsh command that runs sleep or asks to hold the step longer than 30 seconds, and a
 * job wait longer than 5 seconds. Under `standard`, as a main Session created before the router preset runs, the shell holds
 * a command 60 seconds and a job wait lasts 30 seconds by default, so a command needs a timeout or the background, and a
 * job wait its timeout; the router preset ends both after 20 and 15 seconds. An ordinary chat with auto-division is not
 * guarded at all: it waits for its own commands like any other chat.
 */
function noWait({ name, arguments: input }: { name: string; arguments: unknown }, routed: () => boolean, foregroundMs = 20_000): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; run_in_background?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (name === 'bash' || name === 'pwsh') {
    const sleeps = typeof args.command === 'string' && SLEEP.test(args.command)
    if (sleeps || typeof args.timeoutMs === 'number' && args.timeoutMs > Math.max(60_000, foregroundMs * 3)) return NO_WAIT
    if (args.timeoutMs === undefined && args.run_in_background !== true && !routed()) return DEFAULT_WAIT
  }
  if (name === 'job_output' && args.wait === true && (typeof args.timeout_ms === 'number' ? args.timeout_ms >= 30_000 : !routed())) return NO_WAIT
  return undefined
}

/**
 * Creates and decorates orchestrator and worker DSH `Agent` sessions with role models, system prompt sections from `Prompts`, runtime skills, and restricted tool sets.
 * `Runtime`, `DshExecutor`, `MasterAssessor`, `Settings`, and management routes/tools use it to ensure sessions, deliver deduplicated messages via `AgentDelivery`, and process ordered `relay` and `notice` effects.
 * Feeds session events into `RetryHealth` to report model budget waits on the `models` `HealthEntry`, and durably records which prompt revisions each session has worked under in `Store` (`KV.sessions.prompts`) to authorize prompt version reads.
 */
export class Sessions {
  private readonly agentDelivery: AgentDelivery
  /** Decorated agents mapped to their registered disposers and skill scope until the agent is disposed or `Sessions.dispose()` runs. */
  private readonly bindings = new Map<Agent, SessionBinding>()
  /** 正在准备中的继任主会话，在指针切换前创建时即按主协调者身份装配工具与提示词。 */
  private readonly pendingOrchestrators = new Set<string>()
  /** 用户在普通聊天中显式切换到 Super Agent 路由预设的会话集合。 */
  private readonly chatCoordinators = new Set<string>()
  private readonly retryHealth = new RetryHealth()
  /** Daily token accounting; `Sessions` feeds every Session event into it, subagents included. */
  readonly usage: UsageMeter
  private readonly ctx: Context
  /** Registers ordered `relay` and `notice` effect handlers that deliver to the main Session. */
  constructor(private readonly host: SessionsHost) {
    this.ctx = host.context
    this.usage = host.usage
    this.agentDelivery = new AgentDelivery(host.context)
    // Deliver relays and notices to the main Session in the order they were queued.
    host.effects.handle('relay', ({ text }, requestId) => this.prompt(host.masterId, requestId, text, 'steer'), { ordered: true })
    host.effects.handle('notice', ({ value, summary }, name) => this.inject(name, value, summary), { ordered: true })
  }
  /** Subscribes to host agent and session events so newly created sessions are decorated and model-budget retries are reflected in health. Call once at startup. */
  install(): void {
    const ctx = this.ctx
    ctx.on('agent/disposed', ({ agent }) => {
      this.release(agent)
      this.retryHealth.clear(agent.id); this.updateModelHealth()
    })
    ctx.on('session/event', (session, event) => {
      const agent = ctx.agents.get(session.id)
      const binding = agent && agent.session === session ? this.bindings.get(agent) : undefined
      // Count usage for every Session the operator's limit covers, including a worker's subagents, before the per-Session
      // checks below skip them: a subagent spends the same allowance.
      this.usage.observe(event)
      if (event.type === 'request/header' || event.type === 'model/selection') {
        const data = (event.data ?? {}) as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
        if (typeof data.provider === 'string' || typeof data.model === 'string') {
          this.host.observeModelCall?.(session.id, {
            ...(typeof data.provider === 'string' ? { provider: data.provider } : {}),
            ...(typeof data.model === 'string' ? { model: data.model } : {}),
            ...(typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {}),
          })
        }
      }
      if (!agent || !binding) return
      this.retryHealth.observe(agent.id, event)
      this.updateModelHealth()
    })
    ctx.on('agent/created', async ({ agent }) => { await this.decorate(agent); return undefined })
    // Opening a Session in DSH's Web UI before its first turn may select the default preset for it: select ours again. After
    // its first turn DSH refuses any selection, which leaves it as it is.
    // Subscribe on the root context directly so preset switches are never missed regardless of agentPresets activation order.
    ctx.on('agent-preset/selected', (sessionId, preset) => {
      const ticketId = ticketOfSession(this.host.store, sessionId), agent = ctx.agents.get(sessionId as SessionId)
      const division = this.host.store.get(KV.sessions.divisionOwner(sessionId))
      const ours = sessionId === this.host.masterId ? ROUTER_PRESET
        : (ticketId && this.host.store.tickets.get(ticketId)) || division ? WORKER_PRESET : undefined
      if (!ours && agent && !this.bindings.get(agent)?.subagent) {
        if (preset === ROUTER_PRESET) {
          // 用户在普通聊天中手动选择了「Super Agent · 自动分工协调」预设：持久记录并装配为可交互协调入口。
          this.chatCoordinators.add(sessionId)
          this.host.store.set(KV.sessions.chatCoordinator(sessionId), true)
          void this.redecorate(agent)
          return
        }
        if (this.chatCoordinators.has(sessionId) || this.host.store.get(KV.sessions.chatCoordinator(sessionId))) {
          // 用户从自动分工预设切回普通预设：撤销持久化标记并立即释放 orchestrator_* 工具权限。
          this.chatCoordinators.delete(sessionId)
          if (typeof this.host.store.delete === 'function') this.host.store.delete(KV.sessions.chatCoordinator(sessionId))
          else this.host.store.set(KV.sessions.chatCoordinator(sessionId), false)
          this.release(agent)
          return
        }
      }
      if (!ours || preset === ours || !agent) return
      let presets: { select(agent: Agent, preset: string): Promise<string> } | undefined
      try { presets = ctx.get('agentPresets') as typeof presets } catch { presets = undefined }
      presets?.select(agent, ours).catch(() => {})
    })
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle' && !this.host.closing()) { this.retryHealth.clear(agent.id); this.updateModelHealth() }
    })
  }
  /** 释放旧绑定并重新按最新角色装配会话。 */
  private async redecorate(agent: Agent): Promise<void> {
    this.release(agent)
    await this.decorate(agent)
  }
  /**
   * Resolves or creates session `id` in workspace `cwd`, initializes its role model, decorates it with prompts/skills/tools,
   * sets `danger-full-access` permissions, and renames it to `title`.
   * `hard` is the difficulty verdict for a worker Session: the Routing settings pick the approved model from it, so two
   * Sessions of one job can run on different models without either leaving the operator's allowance.
   */
  async ensure(id: string, cwd: string, title: string, role: 'orchestrator' | 'worker', hard = false, ticketId?: string): Promise<Agent> {
    const ctx = this.ctx
    // A Session name is durable identity: it is persisted, put in URLs and matched back to a ticket, so a name that
    // cannot be matched is refused here rather than at the first routing decision that cannot find its ticket.
    if (!validSessionId(id)) throw new Error(`Refusing to create a Session whose id is not a usable name: ${JSON.stringify(id)}`)
    // A worker's ticket is recorded before the Session exists, so every later lookup — decoration, tools, mandate,
    // routing after a handover — reads one authoritative answer instead of slicing the name.
    const owner = role === 'worker' ? ticketId : undefined
    if (role === 'worker' && owner === undefined) throw new Error(`Refusing to create worker Session ${id} without its ticket`)
    if (owner !== undefined) this.host.store.set(KV.sessions.owner(id), owner)
    if (role === 'orchestrator') this.pendingOrchestrators.add(id)
    try {
      let result = await ctx.sessionController.resolveAgent(id as SessionId)
      if ('error' in result && result.error.code === 'session/not-found') {
        const workspace = await ctx.workspaceRegistry.create(cwd)
        // A Session keeps the preset it was created with, one of the bundle's own (cordis.patch.yml).
        await ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id,
          agentPreset: role === 'worker' ? WORKER_PRESET : ROUTER_PRESET })
        result = await ctx.sessionController.resolveAgent(id as SessionId)
      }
      if ('error' in result) throw result.error
      const settings = this.host.store.settings()
      const task = role === 'worker' ? ticketOfSession(this.host.store, id) : undefined
      if (task && settings.routing.multiSession === 'auto' && !this.host.store.get(KV.sessions.teamModels(task))) {
        this.host.store.set(KV.sessions.teamModels(task), { inherited: this.operatorModel(),
          models: [],
          overrides: normalizeRoutingOverrides(settings.routing),
          max: settings.routing.maxSessions, slots: {}, ...(settings.routing.thinking === 'auto' ? { autoHard: hard } : {}) })
      }
      // An orchestrator decides whether to take work, so its model comes from the Eval settings. A worker's comes from
      // whatever the operator is using right now, unless they configured a model or asked the approved list to win.
      const rawModel = role === 'orchestrator' ? settings.eval.model : this.workerModel(settings, hard)
      const toInit = role === 'orchestrator' && rawModel && !rawModel.reasoningEffort && (settings.routing.coordinatorThinking ?? 'medium')
        ? { ...rawModel, reasoningEffort: settings.routing.coordinatorThinking }
        : rawModel
      await initializeRoleModel(ctx, result.agent, toInit, false, role === 'worker' && settings.routing.thinking === 'auto' ? hard : undefined)
      // 若之前以普通/子会话身份装配过，先释放旧绑定再按当前角色（如继任主会话）重装工具。
      const existing = this.bindings.get(result.agent)
      if (existing && (role === 'orchestrator') !== !!existing.master) await this.redecorate(result.agent)
      else await this.decorate(result.agent)
      await ctx.sessionController.rename({ sessionId: id as SessionId, title })
      this.applyDefaultPermission(result.agent)
      return result.agent
    } finally {
      if (role === 'orchestrator') this.pendingOrchestrators.delete(id)
    }
  }
  /**
   * 为子会话接班（M06）创建或恢复继任子会话：保留父会话、所属工单与原模型槽位（不额外消耗并发名额）。
   */
  async ensureSubagent(id: string, cwd: string, title: string, options: {
    parentId: string; ticketId?: string | undefined; slot?: number | undefined; model?: RoleModel | null | undefined; autoHard?: boolean | undefined
  }): Promise<Agent> {
    if (!validSessionId(id)) throw new Error(`Refusing to create a Session whose id is not a usable name: ${JSON.stringify(id)}`)
    const { parentId, ticketId, slot, model, autoHard } = options
    this.host.store.set(KV.sessions.subagentParent(id), parentId)
    if (ticketId) this.host.store.set(KV.sessions.subagentTicket(id), ticketId)
    if (ticketId && slot !== undefined) {
      const saved = this.host.store.get(KV.sessions.teamModels(ticketId))
      if (saved && saved.slots[id] !== slot) {
        saved.slots[id] = slot
        this.host.store.set(KV.sessions.teamModels(ticketId), saved)
      }
    }
    let result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const workspace = await this.ctx.workspaceRegistry.create(cwd)
      await this.ctx.sessionController.create({ sessionId: id as SessionId, workspaceId: workspace.id, agentPreset: 'standard' })
      result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    await this.limitSubagent(result.agent)
    if (model && !result.agent.session.snapshotEvents().some(event => event.type === 'model/selection')) {
      await initializeRoleModel(this.ctx, result.agent, model, true, autoHard)
    }
    await this.ctx.sessionController.rename({ sessionId: id as SessionId, title })
    this.applyDefaultPermission(result.agent)
    return result.agent
  }
  /**
   * 为复杂任务创建或接续一个独立可打开的分工对话（M07），在宿主会话列表可见且可由用户随时点开继续交互。
   * 当提供 workspaceId（来自发起聊天归属工作区）时直接挂到同一工作区侧栏，不设置 parentSession。
   */
  async ensureDivision(id: string, cwd: string, title: string, options: {
    taskId: string; divisionId: string; model: RoleModel | null; autoHard?: boolean | undefined; workspaceId?: string | undefined
  }): Promise<Agent> {
    if (!validSessionId(id)) throw new Error(`Refusing to create a Session whose id is not a usable name: ${JSON.stringify(id)}`)
    this.host.store.set(KV.sessions.divisionOwner(id), { taskId: options.taskId, divisionId: options.divisionId })
    let result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const registry = this.ctx.workspaceRegistry as {
        create(path: string): Promise<{ id: string }>
        get?(id: string): { id: string; path?: string } | undefined
      }
      const existingWs = options.workspaceId && typeof registry.get === 'function'
        ? registry.get(options.workspaceId)
        : (options.workspaceId ? { id: options.workspaceId } : undefined)
      const workspace = existingWs ?? await registry.create(cwd)
      await this.ctx.sessionController.create({
        sessionId: id as SessionId,
        workspaceId: workspace.id as import('@deepseek-ai/dsh-workspace').WorkspaceId,
        agentPreset: WORKER_PRESET,
      })
      result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    const settings = this.host.store.settings()
    const hard = options.autoHard ?? (settings.routing.thinking === 'auto' ? true : undefined)
    await initializeRoleModel(this.ctx, result.agent, options.model, false, settings.routing.thinking === 'auto' ? hard : undefined)
    await this.decorate(result.agent)
    await this.ctx.sessionController.rename({ sessionId: id as SessionId, title })
    this.applyDefaultPermission(result.agent)
    return result.agent
  }
  /** Create or resolve a top-level chat session to take over a relayed ordinary/coordinator chat in the same sidebar. */
  async ensureChatRelay(id: string, cwd: string, title: string, options: {
    chatCoordinator: boolean; model: RoleModel | null; workspaceId?: string | undefined; agentPreset?: string | undefined
  }): Promise<Agent> {
    if (!validSessionId(id)) throw new Error(`Refusing to create relay chat session with invalid id: ${id}`)
    let result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    if ('error' in result && result.error.code === 'session/not-found') {
      const registry = this.ctx.workspaceRegistry as { create(path: string): Promise<{ id: string }>; get?(id: string): { id: string } | undefined }
      const ws = (options.workspaceId && registry.get?.(options.workspaceId)) || await registry.create(cwd)
      const preset = options.chatCoordinator ? ROUTER_PRESET : (options.agentPreset ?? 'standard')
      await this.ctx.sessionController.create({
        sessionId: id as SessionId,
        workspaceId: ws.id as import('@deepseek-ai/dsh-workspace').WorkspaceId,
        agentPreset: preset,
      })
      result = await this.ctx.sessionController.resolveAgent(id as SessionId)
    }
    if ('error' in result) throw result.error
    if (options.chatCoordinator) {
      this.chatCoordinators.add(id)
      this.host.store.set(KV.sessions.chatCoordinator(id), true)
    } else {
      this.host.store.set(KV.sessions.chatCoordinator(id), false)
    }
    const model = options.model
    await initializeRoleModel(this.ctx, result.agent, model, false, undefined)
    await this.decorate(result.agent)
    this.applyDefaultPermission(result.agent)
    await this.ctx.sessionController.rename({ sessionId: id as SessionId, title })
    return result.agent
  }
  /** 判断某个普通聊天会话是否由用户启用了「Super Agent · 自动分工协调」预设（跨重启恢复）。 */
  isChatCoordinator(sessionId: string, candidate?: Agent): boolean {
    if (sessionId === this.host.masterId) return false
    if (ticketOfSession(this.host.store, sessionId) !== undefined) return false
    if (this.host.store.get(KV.sessions.divisionOwner(sessionId))) return false
    const agent = candidate ?? this.ctx.agents.get(sessionId as SessionId)
    // A subagent inherits its parent's preset, so a child of a coordinator chat would otherwise read as a coordinator
    // itself and receive the whole ticket-router prompt with its file tools removed. Checked before the remembered
    // flags, which a fork can inherit.
    if (agent && this.isSubagentAgent(agent)) return false
    if (this.chatCoordinators.has(sessionId)) return true
    if (this.host.store.get(KV.sessions.chatCoordinator(sessionId)) === true) return true
    if (!agent) return false
    return this.routed(agent)
  }
  /** Whether `agent` is a child session (a subagent or a teammate) rather than a conversation of its own. */
  private isSubagentAgent(agent: Agent): boolean {
    if (this.bindings.get(agent)?.subagent) return true
    const header = agent.session.header as { parentSession?: string; delegationDepth?: number; origin?: string } | undefined
    return !!header?.parentSession || (header?.delegationDepth ?? 0) > 0 || header?.origin === 'subagent'
  }
  /** 查询指定会话在宿主 workspaceRegistry 中归属的工作区 ID 与目录路径（R02 同工作区侧栏）。 */
  async resolveSessionWorkspace(sessionId: string): Promise<{ workspaceId?: string; cwd?: string }> {
    const registry = this.ctx.workspaceRegistry as {
      list?(): readonly { id: string; path: string; sessionIds?: readonly string[] }[]
      resolveByPath?(path: string): Promise<{ id: string; path: string } | undefined>
    } | undefined
    try {
      const list = typeof registry?.list === 'function' ? registry.list() : []
      const owned = list.find(ws => ws.sessionIds?.includes(sessionId))
      if (owned) return { workspaceId: owned.id, cwd: owned.path }
    } catch { /* ignore workspace lookup error and fall back to header cwd */ }
    const agent = this.ctx.agents.get(sessionId as SessionId)
    let cwd = (agent?.session?.header as { cwd?: string } | undefined)?.cwd
    if (!cwd && typeof this.ctx.sessionController?.inspect === 'function') {
      try {
        const inspected = await this.ctx.sessionController.inspect(sessionId as SessionId) as { header?: { cwd?: string } } | undefined
        cwd = inspected?.header?.cwd
      } catch { /* ignore inspect failure */ }
    }
    if (cwd) {
      try {
        const matched = typeof registry?.resolveByPath === 'function' ? await registry.resolveByPath(cwd) : undefined
        if (matched) return { workspaceId: matched.id, cwd: matched.path }
      } catch { /* keep raw cwd */ }
      return { cwd }
    }
    return {}
  }
  /** 读取某个指定会话当前选用的模型（先读 model/selection，再读 requestHeader；绝不跨会话读取其他窗口）。 */
  /** True when this session is an ordinary user chat (not ticket, division or coordinator) tracked only for archiving. */
  isPlainChat(sessionId: string): boolean {
    for (const [agent, binding] of this.bindings) if (agent.id === sessionId) return binding.plainChat === true
    return false
  }
  /** Default permission preset from profile (used only for explicit relayed sessions that should inherit it). */
  applyDefaultPermission(agent: Agent): void {
    try {
      const svc = this.ctx.get('permissionPresets') as { defaultPreset?: string } | undefined
      const preset = svc?.defaultPreset
      if (preset && preset !== 'custom') this.ctx.permissionPresets.set(agent.session, preset)
    } catch { /* inherit whatever DSH assigned at creation */ }
  }
  /** Session ids of live worker agents bound to `ticketId`. */
  listWorkersForTicket(ticketId: string): string[] {
    const out: string[] = []
    for (const [agent] of this.bindings) {
      if (this.ticketOf(agent)?.id === ticketId) out.push(agent.id)
    }
    return out
  }
  sessionModel(sessionId: string): RoleModel | null {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    if (!agent) return null
    const events = agent.session.snapshotEvents()
    const selection = events.findLast(event => event.type === 'model/selection')
    if (selection && selection.type === 'model/selection') {
      const { provider, model, reasoningEffort } = selection.data
      if (provider && model) return { provider, model, ...reasoningEffort ? { reasoningEffort } : {} }
    }
    const header = agent.session.requestHeader?.() as { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
    if (header?.config?.provider && header?.config?.model) {
      return {
        provider: header.config.provider,
        model: header.config.model,
        ...(header.config.reasoningEffort ? { reasoningEffort: header.config.reasoningEffort } : {}),
      }
    }
    const reqEvent = events.findLast(event => event.type === 'request/header') as {
      data?: { header?: { config?: { provider?: string; model?: string; reasoningEffort?: string } }; provider?: string; model?: string; reasoningEffort?: string }
    } | undefined
    const cfg = reqEvent?.data?.header?.config ?? reqEvent?.data
    if (cfg?.provider && cfg?.model) {
      return { provider: cfg.provider, model: cfg.model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}) }
    }
    return null
  }
  /**
   * 严格解析发起任务窗口（originSessionId）当前实际生效的供应商与模型（R03）：
   * 1. 原窗口自身最新 model/selection 事件（实时或持久化日志）；
   * 2. 原窗口最新 request/header 实际发送的配置；
   * 3. 原窗口尚未手动选过模型时，读取宿主 modelCatalog().default 有效默认值；
   * 绝不静默借用协调器（masterId）的模型！
   */
  async resolveOriginModel(sessionId: string): Promise<{
    model: RoleModel | null
    source: 'session-selection' | 'session-request' | 'host-default' | 'unresolved'
    error?: string
  }> {
    const liveAgent = this.ctx.agents.get(sessionId as SessionId)
    if (liveAgent) {
      const events = liveAgent.session.snapshotEvents()
      const selection = events.findLast(event => event.type === 'model/selection')
      if (selection && selection.type === 'model/selection' && selection.data.provider && selection.data.model) {
        return {
          model: {
            provider: selection.data.provider,
            model: selection.data.model,
            ...(selection.data.reasoningEffort ? { reasoningEffort: selection.data.reasoningEffort } : {}),
          },
          source: 'session-selection',
        }
      }
      const header = liveAgent.session.requestHeader?.() as { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
      if (header?.config?.provider && header.config.model) {
        return {
          model: {
            provider: header.config.provider,
            model: header.config.model,
            ...(header.config.reasoningEffort ? { reasoningEffort: header.config.reasoningEffort } : {}),
          },
          source: 'session-request',
        }
      }
      const reqEvent = events.findLast(event => event.type === 'request/header') as {
        data?: { header?: { config?: { provider?: string; model?: string; reasoningEffort?: string } }; provider?: string; model?: string; reasoningEffort?: string }
      } | undefined
      const cfg = reqEvent?.data?.header?.config ?? reqEvent?.data
      if (cfg?.provider && cfg?.model) {
        return {
          model: { provider: cfg.provider, model: cfg.model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}) },
          source: 'session-request',
        }
      }
    }
    if (typeof this.ctx.sessionController?.inspect === 'function') {
      try {
        const inspected = await this.ctx.sessionController.inspect(sessionId as SessionId)
        const events = inspected?.events ?? []
        const sel = events.findLast(e => e.type === 'model/selection') as { data?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
        if (sel?.data?.provider && sel.data.model) {
          return {
            model: {
              provider: sel.data.provider,
              model: sel.data.model,
              ...(sel.data.reasoningEffort ? { reasoningEffort: sel.data.reasoningEffort } : {}),
            },
            source: 'session-selection',
          }
        }
        const req = events.findLast(e => e.type === 'request/header') as {
          data?: { header?: { config?: { provider?: string; model?: string; reasoningEffort?: string } }; provider?: string; model?: string; reasoningEffort?: string }
        } | undefined
        const cfg = req?.data?.header?.config ?? req?.data
        if (cfg?.provider && cfg?.model) {
          return {
            model: { provider: cfg.provider, model: cfg.model, ...(cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {}) },
            source: 'session-request',
          }
        }
      } catch { /* fall through to host catalog default */ }
    }
    if (typeof this.ctx.sessionController?.modelCatalog === 'function') {
      try {
        const catalog = await this.ctx.sessionController.modelCatalog()
        const def = catalog?.default
        if (def?.provider && def?.model) {
          return {
            model: {
              provider: def.provider,
              model: def.model,
              ...(def.reasoningEffort ? { reasoningEffort: def.reasoningEffort } : {}),
            },
            source: 'host-default',
          }
        }
        return { model: null, source: 'unresolved', error: 'Host model catalog has no active default model and origin session has no model selection.' }
      } catch (error) {
        return { model: null, source: 'unresolved', error: `Failed to read host model catalog: ${error instanceof Error ? error.message : String(error)}` }
      }
    }
    return { model: null, source: 'unresolved' }
  }
  /** 核对某个显式选择的供应商与模型是否仍在宿主当前可选目录中（按 provider + model 区分同名模型，下架则报错不静默替换）。 */
  async validateModelInCatalog(model: RoleModel): Promise<{ valid: boolean; reason?: string }> {
    if (typeof this.ctx.sessionController?.modelCatalog !== 'function') return { valid: true }
    try {
      const catalog = await this.ctx.sessionController.modelCatalog()
      if (!catalog || !Array.isArray(catalog.groups) || catalog.groups.length === 0) return { valid: true }
      const providerGroup = catalog.groups.find(g => g.id === model.provider)
      if (!providerGroup) {
        return { valid: false, reason: `Provider "${model.provider}" for model "${model.model}" is no longer available in the host model catalog.` }
      }
      const matched = providerGroup.models.find((m: { id: string }) => m.id === model.model)
      if (!matched) {
        return { valid: false, reason: `Model "${model.provider}/${model.model}" is no longer available in the host model catalog.` }
      }
      return { valid: true }
    } catch {
      return { valid: true }
    }
  }
  /** 判断某个会话是否被作为子会话（subagent / teammate）管理。 */
  isSubagent(sessionId: string): boolean {
    const agent = this.ctx.agents.get(sessionId as SessionId)
    return agent ? !!this.bindings.get(agent)?.subagent : false
  }
  /** 判断某个会话是否为 M07 独立分工会话。 */
  divisionOf(sessionId: string): { taskId: string; divisionId: string } | undefined {
    return this.host.store.get(KV.sessions.divisionOwner(sessionId))
  }
  /** 解析子会话的父会话、所属工单及当前模型槽位。 */
  subagentContext(agent: Agent): { parentId?: string; ticketId?: string; slot?: number; model: RoleModel | null; autoHard?: boolean } {
    const parentId = agent.session.header.parentSession ?? this.host.store.get(KV.sessions.subagentParent(agent.id))
    let ancestor = parentId
    for (let depth = 0; ancestor !== undefined && ticketOfSession(this.host.store, ancestor) === undefined && depth < 8; depth++) {
      ancestor = this.ctx.agents.get(ancestor as SessionId)?.session.header.parentSession ?? this.host.store.get(KV.sessions.subagentParent(ancestor))
    }
    const ticketId = (ancestor === undefined ? undefined : ticketOfSession(this.host.store, ancestor))
      ?? this.host.store.get(KV.sessions.subagentTicket(agent.id))
    const saved = ticketId ? this.host.store.get(KV.sessions.teamModels(ticketId)) : undefined
    const slot = saved?.slots[agent.id]
    const model = slot !== undefined && saved ? (saved.overrides?.[String(slot)] ?? saved.models[slot] ?? saved.inherited) : this.sessionModel(agent.id)
    return { ...(parentId ? { parentId } : {}), ...(ticketId ? { ticketId } : {}), ...(slot !== undefined ? { slot } : {}),
      model, ...(saved?.autoHard !== undefined ? { autoHard: saved.autoHard } : {}) }
  }
  /**
   * The model a worker Session runs on, in the order the operator meant by the settings.
   *
   * 1. An explicit Execution model — they typed it, so it wins.
   * 2. The model they are using in their own Session right now (`inheritOperatorModel: 'prefer'`, the default) — the
   *    plainest reading of "use whatever I am using".
   * 3. The approved route for this difficulty (`'strict'`, or when nothing is selected this Session).
   * 4. DSH's own default, when none of the above applies.
   */
  private workerModel(settings: Settings, hard: boolean): RoleModel | null {
    if (settings.executor.model) return settings.executor.model
    const operator = this.operatorModel()
    const inherit = settings.routing.inheritOperatorModel
    // `modelFor` reads the operator model as the fallback and only keeps it under `prefer`; passing it in both modes is
    // what lets `strict` deliberately ignore it.
    return modelFor(settings.routing, operator, hard, inherit)
  }
  /**
   * The model the operator's own main Session is running on, read live.
   *
   * A worker that inherits it is what people mean by "use whatever I am using": they picked a model in the panel, and a
   * background session silently running on something else is a surprise, not a default. This is a fallback rather than
   * the first choice — an approved routing list and an explicit Execution model still win — so a deliberate configuration
   * is never overridden by an incidental one.
   *
   * Returns null when the main Session is not loaded yet or has no selection, in which case nothing is seeded and DSH's
   * own default applies, exactly as before.
   */
  private operatorModel(): RoleModel | null {
    const main = this.ctx.agents.get(this.host.masterId as SessionId)
    if (!main) return null
    const events = main.session.snapshotEvents()
    const selection = events.findLast(event => event.type === 'model/selection')
    if (selection && selection.type === 'model/selection' && selection.data.provider && selection.data.model) {
      // The provider, model and effort live in `data`, not in the event's own fields.
      const { provider, model, reasoningEffort } = selection.data
      return { provider, model, ...reasoningEffort ? { reasoningEffort } : {} }
    }
    // A main Session that never chose a model is still running on one: the route its last request went out with. Reading
    // only `model/selection` made such a Session look like it had chosen nothing, so every worker silently fell back to
    // the approved list instead of the model the operator is actually watching.
    const header = main.session.requestHeader?.() as { config?: { provider?: string; model?: string; reasoningEffort?: string } } | undefined
    const config = header?.config
    if (!config?.provider || !config.model) return null
    return { provider: config.provider, model: config.model, ...config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {} }
  }
  /** Returns whether `sessionId` already holds the message delivered under `requestId`, or `false` if the session does not exist. */
  async holds(sessionId: string, requestId: string): Promise<boolean> {
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    return !('error' in result) && await this.agentDelivery.holds(result.agent, key(requestId))
  }
  /**
   * Injected after construction by Runtime (`SessionArchiveJanitor`). When set, delivering new work to a session that SA
   * auto-archived first lifts SA's archive mark so the turn is not rejected by the host's `ArchivedSessionGate`. Sessions
   * archived by a person in the UI are left untouched.
   */
  autoArchiveJanitor?: Pick<SessionArchiveJanitor, 'archivedByUs' | 'unarchiveForDelivery'>

  /** Deliver a message once per request id: to the next turn, the current one, or `inject`ed with its label without waking the agent. */
  async prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer' | { inject: string }, authorize?: () => void,
    accepted?: () => void): Promise<void> {
    if (this.autoArchiveJanitor?.archivedByUs(sessionId)) {
      await this.autoArchiveJanitor.unarchiveForDelivery(sessionId)
    }
    const result = await this.ctx.sessionController.resolveAgent(sessionId as SessionId)
    if ('error' in result) throw result.error
    await this.agentDelivery.send(result.agent, key(requestId), text, mode, this.host.lifetime, authorize, accepted)
  }
  /** The id of the message `prompt` delivers under `requestId`, which DSH's inbox events name it by. */
  promptedId(requestId: string): MessageId { return messageId(key(requestId)) }
  /**
   * Every Session this plugin decorated, as `{ id, agent }`: the main Session and each ticket's worker, never a subagent.
   * A context archiver measures these; it is a live view, so a Session disposed since the last read is absent.
   */
  managed(): { id: string; agent: Agent }[] {
    return [...this.bindings.entries()].flatMap(([agent, binding]) => binding.subagent ? [] : [{ id: agent.id, agent }])
  }
  /**
   * Every Session this plugin decorated that fills a context window, subagents included.
   *
   * `managed()` is the set the ticket machinery works on, and a subagent has no ticket of its own, so it was excluded
   * from archiving entirely — the one class of Session the operator's "every Session continues in a new one at 60%"
   * rule never reached. This is the set the archiver measures; a subagent has no ticket either, so it compacts in
   * place (a subagent cannot be handed over: its transcript is the parent's answer, and its parent is mid-turn).
   */
  archivable(): { id: string; agent: Agent }[] {
    return [...this.bindings.entries()].map(([agent]) => ({ id: agent.id, agent }))
  }
  /** Enqueues a steering relay to the main Session; relays are durable and retried by `Effects` until delivered, at most once per `requestId`. */
  relay(requestId: string, text: string): void { this.host.effects.enqueue('relay', requestId, { text }) }
  /** Enqueues a durable background notice for injection into the main Session; a new notice with the same `name` replaces a still-waiting notice of that `name`. */
  notify(name: string, value: Record<string, unknown>, summary: string): void { this.host.effects.enqueue('notice', name, { value, summary }) }
  /** Waits for currently runnable `notice` effects to settle and returns `'injected'` if notice `name` has reached the main Session or `'pending'` if it is still queued. */
  async delivery(name: string): Promise<'injected' | 'pending'> {
    await this.host.effects.idle('notice')
    return this.host.effects.pending('notice', name) ? 'pending' : 'injected'
  }
  /** Injects a notice into the main Session without waking it; no-op if the main Session does not exist yet. */
  private async inject(name: string, value: Record<string, unknown>, summary: string): Promise<void> {
    const resolved = await this.ctx.sessionController.resolveAgent(this.host.masterId as SessionId)
    if ('error' in resolved) return
    // Deduplicate by notice name and payload hash so retries are idempotent while updated payloads still deliver.
    const text = JSON.stringify(value)
    await this.agentDelivery.send(resolved.agent, `notice:${name}:${key(text)}`, text, { inject: summary }, this.host.lifetime)
  }
  /** Returns the current prompt revision, the active prompt revision of each loaded Session, and whether the main Session still has a pending `'prompts'` notice. */
  status() {
    const { store, prompts, effects } = this.host
    const sessions = store.keys(KV.sessions.prompts).flatMap(name => {
      const sessionId = name.slice(KV.sessions.prompts.prefix.length), revision = store.get(name)?.at(-1)
      return this.ctx.agents.get(sessionId as SessionId) && revision !== undefined ? [{ sessionId, revision }] : []
    })
    return { revision: prompts.current().revision, sessions, notificationPending: effects.pending('notice', 'prompts') }
  }
  /** Returns the prompt version a Session runs under (the one bound on its latest model request, or the current version). */
  promptVersion(sessionId: string): PromptVersion {
    const revision = this.host.store.get(KV.sessions.prompts(sessionId))?.at(-1)
    return revision === undefined ? this.host.prompts.current() : this.host.prompts.version(revision)
  }
  /** Whether a Session is authorized to read `revision` (its active revision or any revision it previously ran under). */
  mayRead(sessionId: string, revision: number): boolean {
    return revision === this.promptVersion(sessionId).revision || (this.host.store.get(KV.sessions.prompts(sessionId)) ?? []).includes(revision)
  }
  /** Returns a tool registrar for `agent` that renders tool output as JSON text and attaches `output.image` as an image when present. */
  private registerTool(agent: Agent, binding: SessionBinding): RegisterTool {
    return (name, description, schema, execute) => {
      binding.disposers.push(agent.ctx.tools.register({ name, description, parameters: z.toJSONSchema(schema),
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => {
          const text = { type: 'text' as const, text: JSON.stringify(value) }
          const image = value && typeof value === 'object' && 'image' in value ? (value as { image: never }).image : undefined
          return image ? [text, { type: 'image' as const, attachment: image }] : [text]
        } },
        execute: (args, execution) => execute(schema.parse(args), execution.signal) }))
    }
  }
  /** Returns `sessionId`'s active model-budget retry state (`{ model_retry }`) for status listings, or `{}` when not waiting on one. */
  modelRetry(sessionId: string | undefined) {
    const retry = sessionId ? this.retryHealth.get(sessionId) : undefined
    return retry ? { model_retry: retry } : {}
  }
  private updateModelHealth(): void {
    const retries = this.retryHealth.list()
    this.host.health.set(retries.length
      ? { state: 'error', detail: retries.slice(0, 5).map(item => `${item.sessionId}: ${item.provider} is over its model budget; retried ${item.attempts} times, waiting since ${item.since}; the model and retry policy are unchanged`).join('; ') + (retries.length > 5 ? `; ${retries.length - 5} more Sessions` : ''), at: retries.at(-1)!.lastAt }
      : { state: 'ready', detail: 'No managed Session is waiting on a model budget retry' })
  }
  /**
   * Attach lightweight division-opening capability to an ordinary top-level chat (`standard` preset, etc.) without
   * stripping any of its native tools or replacing its system prompt. Gives `orchestrator_dispatch`/`division_send`/
   * `division_status` + `task_split`/`task_send`/`task_status`/`task_list` short aliases, plus a compact guidance section.
   */
  private attachPlainChatDivisionSupport(agent: Agent, binding: SessionBinding): void {
    const host = this.host
    binding.disposers.push(agent.ctx.systemPrompt.section({
      name: 'dsh-superagent-plain-chat-coordination',
      order: 10001,
      interpolate: false,
      text: () => {
        const routing = host.store.settings().routing
        return [
          '## Parallel Division Sessions Available',
          `When the user gives a complex task with multiple independent deliverables (or asks you to open new chats / 分工 / 多会话), call \`task_split\` (or \`orchestrator_dispatch\`) to open separate division conversations in this same workspace sidebar (max ${routing.maxSessions} per task).`,
          '- Keep simple questions in this chat. When splitting, give each division its own files (`division_id`, `title`, `brief`), and pass optional `model` only if the user asked for a specific model on that division.',
          '- Reports come back as `[division_report]`. Wait until divisions reach terminal states before summarizing the whole job to the user; do not claim work is done while divisions are still running.',
        ].join('\n')
      },
    }))
    const mainTools = host.tools(agent, undefined)
    const shortNames: Record<string, string> = {
      orchestrator_dispatch: 'task_split',
      orchestrator_division_send: 'task_send',
      orchestrator_division_status: 'task_status',
    }
    for (const tool of mainTools.filter(item => CHAT_COORDINATOR_TOOLS.has(item.name))) {
      const reg = this.registerTool(agent, binding)
      reg(tool.name, tool.description, tool.schema, tool.execute)
      const aliasName = shortNames[tool.name]
      if (aliasName) reg(aliasName, `Short alias of ${tool.name}.`, tool.schema, tool.execute)
    }
    const statusTool = mainTools.find(item => item.name === 'orchestrator_division_status')
    if (statusTool) {
      const reg = this.registerTool(agent, binding)
      const schema = z.object({ task_id: z.string().optional() })
      reg('task_list', 'List all division plans and their member sessions with live statuses.', schema, async args => {
        return (await statusTool.execute(schema.parse(args), new AbortController().signal)) as Record<string, unknown>
      })
    }
  }

  private ticketOf(agent: Agent): Ticket | undefined {
    const ticketId = ticketOfSession(this.host.store, agent.id)
    return ticketId === undefined ? undefined : this.host.store.tickets.get(ticketId)
  }
  private async decorate(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const host = this.host
    const isCoreMaster = agent.id === host.masterId || this.pendingOrchestrators.has(agent.id)
    const isChatCoord = !isCoreMaster && this.isChatCoordinator(agent.id, agent)
    if (isChatCoord) this.chatCoordinators.add(agent.id)
    const master = isCoreMaster || isChatCoord
    const ticket = master ? undefined : this.ticketOf(agent)
    const division = master || ticket ? undefined : this.host.store.get(KV.sessions.divisionOwner(agent.id))
    if (!master && !ticket && !division) {
      // Ordinary user chat (any preset, e.g. default `standard` when clicking "+ new chat"): keep all of its native
      // file/shell/search tools, add the 3 division tools (plus task_* short aliases) and a short coordination hint so
      // opening a brand-new chat on top CAN proactively spawn parallel division conversations. ContextArchiver also
      // tracks it via plainChat so context pressure still auto-compacts or hands over. Never mutate its model.
      if (!this.isSubagentAgent(agent) && agent.session.header.agentPreset !== undefined) {
        const plainBinding: SessionBinding = { disposers: [], plainChat: true }
        this.bindings.set(agent, plainBinding)
        this.attachPlainChatDivisionSupport(agent, plainBinding)
      }
      await this.limitSubagent(agent)
      return
    }
    const binding: SessionBinding = { disposers: [], ...(master ? { master: true as const } : {}), ...(division ? { division } : {}) }
    this.bindings.set(agent, binding)
    this.retryHealth.restore(agent.id, agent.session.snapshotEvents())
    if (agent.status === 'idle') this.retryHealth.clear(agent.id)
    this.updateModelHealth()
    // Disable variable interpolation so literal ${{ ... }} expressions in team prompts are preserved.
    // The ticket-router prompt belongs to the main Session and to workers, which route and execute tickets. An ordinary
    // chat that only turned on auto-division gets the short interactive section below instead: the router prompt is tens
    // of thousands of characters about GitHub tickets and reply policy, which has nothing to do with splitting a task
    // across sessions and only makes the model slower and less sure of what it may do.
    if (!isChatCoord) {
      binding.disposers.push(agent.ctx.systemPrompt.section({ name: 'dsh-superagent-policy', order: 9999, interpolate: false, text: context => {
        const version = this.promptFor(agent, context?.signal !== undefined)
        const current = ticket && host.store.tickets.get(ticket.id)
        const composed = host.prompts.compose(version.config, master ? 'orchestrator' : 'worker', current ? host.environment(current) : undefined)
        return `[dsh-superagent prompt revision ${version.revision}]\n${composed}\n${current ? mandateInstructions(current.mandate) : ''}`
      }, ...(isCoreMaster ? { complete: true } : {}) }))
    }
    if (isChatCoord) {
      binding.disposers.push(agent.ctx.systemPrompt.section({
        name: 'dsh-superagent-chat-coordinator',
        order: 10000,
        interpolate: false,
        text: () => {
          const routing = host.store.settings().routing
          return [
            '## Super Agent · Interactive Workspace Coordination Mode',
            `You are running in interactive "Super Agent · Auto-Division Coordination" mode (max extra division sessions: ${routing.maxSessions}, difficulty threshold: ${routing.difficultyThreshold}%). You can also pass short aliases \`task_split\`, \`task_send\`, \`task_status\`, \`task_list\`.`,
            '- Save API budget: keep simple, single-step, localized edits, short Q&A, or small reviews in this conversation — NEVER open division sessions for them. Only open divisions for genuinely large tasks with several independent heavy deliverables that truly benefit from parallel work, and open only as many divisions as needed (2-3 for a big task is usually enough, never for show).',
            '- For genuinely large tasks with separable deliverables, call `orchestrator_dispatch` (or `task_split`) with disjoint file scopes so divisions never overwrite one file.',
            '- Only pass `model` on a division or `orchestrator_division_send` when the user asks for a specific model on that division; otherwise divisions inherit this chat\'s active model.',
            '- Reports arrive via `[division_report]` messages. Do not poll `task_status`/`task_list` in a loop — trust batch reports, and only check on demand. Finished division and review copy sessions are automatically quiesced and archived from the sidebar so they stop consuming API calls; if you later send new work to an auto-archived division, SA unarchives it automatically.',
            '- A report rejected by the code-level verification gate with `[自动验收未通过]` is NOT recorded as complete: fix and re-report with a fresh `event_id`.',
          ].join('\n')
        },
      }))
    }
    // A recreated skill scope (e.g. after the skills service restarts) starts empty, so reset `binding.skills` before rebinding.
    const skillScope = agent.ctx.inject(['skills'], scope => {
      binding.scope = scope
      binding.skills = undefined
      this.bindSkills(binding, host.prompts.current())
    })
    binding.disposers.push(() => { skillScope.dispose().catch((error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release a skill scope: %s', String(error)) }) })
    await skillScope
    // Bail out if the agent was disposed while awaiting the skill scope.
    if (this.bindings.get(agent) !== binding) return
    const register = this.registerTool(agent, binding)
    if (division) {
      for (const tool of host.divisionTools?.(agent, division.taskId, division.divisionId) ?? []) register(tool.name, tool.description, tool.schema, tool.execute)
      const parent = scopeParentOf(agent)
      const divTools = host.divisionTools?.(agent, division!.taskId, division!.divisionId).map(tool => tool.name) ?? []
      const divisionPool = [...WORK_TOOLS, ...divTools]
      const known = allowWithProfileTools(agent, parent, divisionPool, DIVISION_EXCLUDED_BUILTINS)
      binding.disposers.push(agent.ctx.tools.restrict({ allow: known }), agent.ctx.tools.guard(() => {
        const linked = host.store.tickets.get(division.taskId)
        if (linked && !liveTicket(linked)) return 'Ticket ended; new work needs a new authorized ticket'
        const plan = host.store.get(KV.sessions.divisions(division.taskId))
        const row = plan?.divisions.find(item => item.divisionId === division.divisionId)
        if (!row || row.status === 'stopped') return 'Division was stopped'
        return undefined
      }))
      return
    }
    const mainTools = host.tools(agent, ticket)
    const shortNames: Record<string, string> = {
      orchestrator_dispatch: 'task_split',
      orchestrator_division_send: 'task_send',
      orchestrator_division_status: 'task_status',
    }
    for (const tool of (isChatCoord ? mainTools.filter(item => CHAT_COORDINATOR_TOOLS.has(item.name)) : mainTools)) {
      register(tool.name, tool.description, tool.schema, tool.execute)
      const aliasName = isChatCoord ? shortNames[tool.name] : undefined
      if (aliasName) {
        register(aliasName, `Short alias of ${tool.name}.`, tool.schema, tool.execute)
      }
    }
    if (isChatCoord) {
      const statusTool = mainTools.find(item => item.name === 'orchestrator_division_status')
      if (statusTool) {
        const schema = z.object({ task_id: z.string().optional() })
        register('task_list', 'List all division plans and their member sessions with live statuses.', schema, async args => {
          return (await statusTool.execute(schema.parse(args), new AbortController().signal)) as Record<string, unknown>
        })
      }
    }
    if (isChatCoord) {
      // Apply routing.coordinatorThinking (default medium) to interactive coordination chats when the session has no
      // explicit model/reasoningEffort choice of its own yet. Never changes the model id itself.
      const hasOwnEffort = agent.session.snapshotEvents().some(event => event.type === 'model/selection' && Boolean(event.data.reasoningEffort))
        || Boolean((agent.session.requestHeader?.() as { config?: { reasoningEffort?: string } } | undefined)?.config?.reasoningEffort)
      const curModel = this.sessionModel(agent.id)
      if (curModel && !hasOwnEffort) {
        const targetEffort = host.store.settings().routing.coordinatorThinking ?? 'medium'
        try {
          const sel = (agent as unknown as { model?: { select?: (s: unknown) => void } }).model?.select
          const resolved = await import('./role-models.ts').then(m => m.resolveRoleModel(this.ctx, { ...curModel, reasoningEffort: targetEffort }))
          if (sel) (agent as unknown as { model: { select: (s: unknown) => void } }).model.select(resolved)
        } catch { /* keep session's default model settings if effort is unsupported */ }
      }
    }
    if (isCoreMaster) {
      // The preset enables `bash` or `pwsh` by platform; restrict only names this host really has. The agent's own view
      // includes the preset's tools, and reading through the parent scope covers a host that keeps them only there.
      const parent = scopeParentOf(agent)
      const shell = ['bash', 'pwsh'].filter(name => agent.ctx.tools.get(name) ?? agent.ctx.tools.get(name, parent))
      binding.disposers.push(agent.ctx.tools.restrict({ allow: ['skill', ...shell, 'read', 'read_image', 'job_output', 'job_list', 'job_kill'] }),
        agent.ctx.tools.guard(execution => noWait(execution, () => this.routed(agent), host.store.settings().executor.foregroundShellMs ?? 20_000)))
    } else if (isChatCoord) {
      // 普通聊天启用自动分工协调时，保留读取、搜索、命令行及用户自装扩展工具（如记忆/MCP/跨会话查询），同时保留防长阻塞守卫。
      const parent = scopeParentOf(agent)
      // An ordinary chat that turned on auto-division keeps doing what an ordinary chat does: reading, searching,
      // editing files and running commands, plus the user's own extension tools (memory, MCP). It is not a
      // background router, so it is not guarded against waiting for its own command.
      const chatPool = ['skill', 'bash', 'pwsh', 'read', 'read_image', 'write', 'edit', 'glob', 'grep', 'job_output', 'job_list', 'job_kill', 'web_search', 'web_fetch', 'todo_write',
        ...CHAT_COORDINATOR_TOOLS, ...CHAT_SHORT_ALIAS_TOOLS]
      const allowed = allowWithProfileTools(agent, parent, chatPool, CHAT_EXCLUDED_BUILTINS)
      const clean = allowed.filter(name => !name.startsWith('orchestrator_') || CHAT_COORDINATOR_TOOLS.has(name))
      binding.disposers.push(agent.ctx.tools.restrict({ allow: clean }))
    } else {
      // An Executor Session keeps the profile's work tools it has, which DSH requires to be known; its own tools are not masked.
      binding.disposers.push(...this.workOnly(agent, ticket!.id))
    }
  }
  /**
   * Whether a Session runs the router preset: as DSH's preset registry last selected it, read through the session projection
   * on a DSH whose registry has no `presetForSession`, else as it was created; `standard`, the safer caps, when unreadable.
   */
  private routed(agent: Agent): boolean {
    try {
      const presets = this.ctx.get('agentPresets') as { presetForSession?: (session: Agent['session']) => string | null } | undefined
      const projections = this.ctx.get('sessionProjections') as { stateOf?: (session: Agent['session'], key: string) => unknown } | undefined
      const selected = typeof presets?.presetForSession === 'function' ? presets.presetForSession(agent.session)
        : projections?.stateOf?.(agent.session, 'agentPreset')
      return (selected ?? agent.session.header.agentPreset) === ROUTER_PRESET
    } catch { return false }
  }
  /**
   * An Executor Session's tools: only the profile's work tools, which DSH requires to be known, and none once its ticket
   * ended. A failed or blocked worker keeps its tools, so a person may continue it in its Session; only automated input waits
   * (see the executor). Read inherited tools through the parent scope, which includes the preset's tools. The global view
   * misses preset tools; the agent's own view also includes local tools such as subagent, which restrict refuses to name.
   */
  private workOnly(agent: Agent, ticketId: string, subagent = false): (() => void)[] {
    const store = this.host.store
    const parent = scopeParentOf(agent)
    // Restrict names global tools, so keep only the names this host actually has: a preset enables `bash` or `pwsh` by platform.
    // A subagent gets the read-and-run subset: it may look and run things to answer the worker, but not edit files behind
    // it (the worker owns the write scope) and not open further team members, which would multiply the ticket's parallelism
    // past what the operator allowed.
    const pool = subagent ? SUBAGENT_TOOLS : WORK_TOOLS
    const known = pool.filter(name => agent.ctx.tools.get(name, parent))
    return [agent.ctx.tools.restrict({ allow: known }), agent.ctx.tools.guard(() => {
      const current = store.tickets.get(ticketId)
      return !current || !liveTicket(current) ? 'Ticket ended; new work needs a new authorized ticket' : undefined
    })]
  }
  /**
   * A subagent of an Executor Session, or of one of its subagents, which runs under DSH's `standard` preset with the worker's
   * permissions, gets the same work tools as the worker, and none once the worker's ticket ended. Any other agent is left as
   * it is.
   */
  private async limitSubagent(agent: Agent): Promise<void> {
    if (this.bindings.has(agent)) return
    const persistedParent = this.host.store.get(KV.sessions.subagentParent(agent.id))
    const directParentId = agent.session.header.parentSession ?? persistedParent
    let parent = directParentId
    // Up the subagents' parents to the worker, which are loaded while their subagents run.
    for (let depth = 0; parent !== undefined && ticketOfSession(this.host.store, parent) === undefined && depth < 8; depth++) {
      parent = this.ctx.agents.get(parent as SessionId)?.session.header.parentSession ?? this.host.store.get(KV.sessions.subagentParent(parent))
    }
    const ticketId = (parent === undefined ? undefined : ticketOfSession(this.host.store, parent))
      ?? this.host.store.get(KV.sessions.subagentTicket(agent.id))
    type TeamsLookup = { tryMembership?(agent: Agent): { name: string; role: string; root: Agent } | undefined }
    const directParentAgent = directParentId !== undefined ? this.ctx.agents?.get(directParentId as SessionId) : undefined
    const parentAgent = parent !== undefined ? this.ctx.agents?.get(parent as SessionId) : directParentAgent
    const teams = resolvePresetService<TeamsLookup>(this.ctx, agent, 'agentTeams')
      ?? (parentAgent ? resolvePresetService<TeamsLookup>(this.ctx, parentAgent, 'agentTeams') : undefined)
      ?? (directParentAgent && directParentAgent !== parentAgent ? resolvePresetService<TeamsLookup>(this.ctx, directParentAgent, 'agentTeams') : undefined)
    const member = teams?.tryMembership?.(agent)
    const attachParentAddressHint = (): (() => void)[] => {
      // Plain subagents (non-Team members) address their parent via exact session ID in `send_message`, not the Team alias `"lead"`.
      if (member || !directParentId) return []
      const sysPrompt = (agent.ctx as unknown as { systemPrompt?: { section?: (opts: Record<string, unknown>) => () => void } }).systemPrompt
      if (typeof sysPrompt?.section !== 'function') return []
      return [sysPrompt.section({
        name: 'dsh-superagent-subagent-parent',
        order: 9998,
        interpolate: false,
        text: () => `Parent session ID: "${directParentId}". When messaging your parent session with send_message, pass target: "${directParentId}" (the Team alias "lead" applies only to Agent Teams teammates).`,
      })]
    }
    if (ticketId === undefined || !this.host.store.tickets.get(ticketId)) {
      const parentPreset = directParentAgent?.session.header.agentPreset
      const isSuperAgentDescendant = directParentId !== undefined && (
        parentPreset === WORKER_PRESET
        || parentPreset === ROUTER_PRESET
        || this.host.store.get(KV.sessions.divisionOwner(directParentId)) !== undefined
      )
      if (isSuperAgentDescendant) {
        const hintDisposers = attachParentAddressHint()
        if (hintDisposers.length > 0) this.bindings.set(agent, { disposers: hintDisposers, subagent: true })
      }
      return
    }
    const ticket = this.host.store.tickets.get(ticketId)!
    // Team membership is journaled before the host announces the child Agent. The serial agent/created hook
    // therefore installs this guard before a reviewer can execute its first tool call.
    if (ticket.review?.state === 'pending' && (!member || (member.role === 'teammate' && member.name === ticket.review.reviewer))) {
      const allowed = new Set(['read', 'read_image', 'glob', 'grep'])
      const dispose = agent.ctx.tools.guard(execution => allowed.has(execution.name) ? undefined : 'Independent review permits read-only tools only')
      this.bindings.set(agent, { disposers: [dispose, ...attachParentAddressHint()], subagent: true })
      return
    }
    if (member?.role === 'teammate' || (!member && (agent.session.header.parentSession === parent || persistedParent === parent))) {
      const saved = this.host.store.get(KV.sessions.teamModels(ticketId))
      if (saved) {
        const currentRouting = typeof this.host.store.settings === 'function' ? this.host.store.settings().routing : undefined
        const effectiveMax = currentRouting ? Math.min(saved.max, currentRouting.maxSessions) : saved.max
        let slot = saved.slots[agent.id]
        let assigned = false
        if (slot === undefined || slot >= effectiveMax) {
          slot = reserveSessionSlot(saved.slots, agent.id, effectiveMax)
          this.host.store.set(KV.sessions.teamModels(ticketId), saved)
          assigned = true
        }
        const slotModel = currentRouting
          ? (configuredSlotModel(currentRouting, slot) ?? (slot < currentRouting.maxSessions ? (saved.overrides?.[String(slot)] ?? saved.models[slot]) : null))
          : (saved.overrides?.[String(slot)] ?? saved.models[slot])
        try { await initializeRoleModel(this.ctx, agent, slotModel ?? saved.inherited, true, saved.autoHard) }
        catch (error) {
          if (assigned) {
            const latest = this.host.store.get(KV.sessions.teamModels(ticketId))
            if (latest?.slots[agent.id] === slot) { delete latest.slots[agent.id]; this.host.store.set(KV.sessions.teamModels(ticketId), latest) }
          }
          throw error
        }
      }
    }
    this.bindings.set(agent, { disposers: [...this.workOnly(agent, ticketId, true), ...attachParentAddressHint()], subagent: true })
  }
  /** Register the skills of a prompt version in the agent's skill scope, in place of an earlier version's. */
  private bindSkills(binding: SessionBinding, version: PromptVersion, includeOperational = false): void {
    const { scope, skills: previous } = binding
    if (!scope || previous?.revision === version.revision) return
    previous?.dispose()
    const disposers: (() => void)[] = []
    const registered = new Set<string>()
    for (const [name, content] of this.host.prompts.skills(version.config)) {
      const bundled = name === 'feishu' || name === 'github' ? bundledSkills[name] : undefined
      const body = version.config.skills[name] ?? ''
      const description = bundled?.description ?? (body.replace(/\s+/g, ' ').slice(0, 120) || 'Custom dsh-superagent operational skill.')
      registered.add(name)
      disposers.push(scope.skills.register({ name: `${SKILL_PREFIX}${name}`, description, content, source: 'runtime',
        ...(bundled ? { resourceBase: { kind: 'directory' as const, path: dirname(bundled.path) } } : {}) }))
    }
    if (includeOperational) {
      for (const [name, skill] of Object.entries(operationalSkills)) {
        if (registered.has(name)) continue
        disposers.push(scope.skills.register({
          name: `${SKILL_PREFIX}${name}`,
          description: skill.description,
          content: skill.content,
          source: 'runtime',
          resourceBase: { kind: 'directory' as const, path: dirname(skill.path) },
        }))
      }
    }
    binding.skills = { revision: version.revision, dispose: () => { disposers.forEach(dispose => dispose()) } }
  }
  /** Return the current prompt version, updating the agent's skills and recording the revision in Store when bound to a model request. */
  private promptFor(agent: Agent, bind: boolean): PromptVersion {
    const version = this.host.prompts.current()
    if (!bind) return version
    const binding = this.bindings.get(agent)
    if (binding) this.bindSkills(binding, version, false)
    const { store } = this.host
    const revisions = store.get(KV.sessions.prompts(agent.id)) ?? []
    const bound = [...revisions.filter(revision => revision !== version.revision), version.revision]
    if (revisions.at(-1) !== version.revision) store.set(KV.sessions.prompts(agent.id), bound)
    return version
  }
  /** Releases registrations for `agent` in reverse order (LIFO); disposing its skill scope releases its skills as well. */
  private release(agent: Agent): void {
    const binding = this.bindings.get(agent)
    if (!binding) return
    this.bindings.delete(agent)
    binding.skills?.dispose()
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { dispose() } catch (error) { this.ctx.logger.warn('dsh-superagent could not release what it registered for a Session: %s', String(error)) }
    }
  }
  /** Releases prompt sections, skills, and tools registered by `Sessions` across all decorated agents. */
  dispose(): void { for (const agent of [...this.bindings.keys()]) this.release(agent) }
}
