/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-subprocess'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { acquireStateLock } from '../infra/state-lock.ts'
import { Engine, key, reasonText, type EngineForSettings, type ReceiveResult, type Ticket, type Trigger } from '../core/index.ts'
import { allowedSender, settingsPolicy } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sessionOf, sourceTrigger, ticketOfSession, triggerMessage } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { KV } from '../kv.ts'
import { Store } from './store.ts'
import { evalsHealth } from './views/overview.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { PanelConnect } from './panel-connect.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost } from './tools/executor.ts'
import { UsageMeter } from './usage.ts'
import { ContextArchiver } from './archive.ts'
import { TurnResumeGuard } from './auto-resume.ts'
import { SessionArchiveJanitor } from './session-archive.ts'
import { DivisionCoordinator } from './divisions.ts'
import { SessionRelay } from './relay.ts'
import { VersionTracker } from './version-info.ts'

// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
  readonly store: Store
  readonly setup: Setup
  readonly prompts: Prompts
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly sessions: Sessions
  /** Today's token count, shared by every session this plugin drives so one daily limit covers all of them. */
  readonly usage: UsageMeter
  readonly archiver: ContextArchiver
  /** Durable turn markers and crash-loop settle guard for restart recovery (adapted from `@deepseek-ai/dsh-session-auto-resume`). */
  readonly recovery: TurnResumeGuard
  /** Automatic sidebar archiving and quiescing of finished/superseded SA-derived copy sessions. */
  readonly sessionArchive: SessionArchiveJanitor
  /** The Session handover: resumable, refused while state would be lost, committed once. */
  readonly relay: SessionRelay
  /** 多会话分工规划协调器（M07）。 */
  readonly divisions: DivisionCoordinator
  /** 运行时加载版本与配置名追踪（M08）。 */
  readonly versions: VersionTracker
  readonly settings: Settings
  readonly executor: DshExecutor
  readonly assessor: MasterAssessor
  readonly outbox: Outbox
  panelConnect!: PanelConnect
  readonly engine: Engine
  readonly passes: Passes
  readonly ready: Promise<void>
  private readonly board = new HealthBoard()
  private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
  /**
   * The Session the main coordinator is on right now.
   *
   * Mutable, and that is the point: the main Session is a Session like any other and fills its context window like
   * any other, so at the archive threshold it hands over to a fresh one too. Every reader goes through this getter,
   * so a handover changes where new work and notices go without touching the twenty-odd call sites.
   */
  get masterId(): string { return this.masterCurrent }
  private masterCurrent = ''
  /** The main-coordinator Sessions this one replaced, oldest first. Kept so an old window's input can be routed. */
  private masterPrevious: string[] = []
  /** Whether the main Session is allowed to hand over (see the relay's `bound` for what can veto it). */
  private readonly masterRelay = new AbortController()
  private readonly sourceLinks = new TextCache(200_000)
  private readonly stopped = new AbortController()
  private readonly disposers: (() => void)[] = []
  private releaseLock?: () => Promise<void>
  private closingFlag = false
  private stopping?: Promise<void>
  private readonly sourceDeps: SourceContextDeps
  private readonly toolHost: MainToolsHost & ExecutorToolsHost
  /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
  private quiet = 0
  constructor(ctx: Context, readonly machine: Machine, restart: () => void) {
    super(ctx, 'orchestrator')
    const runtime = this
    // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
    mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
    const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
    const stateLock = acquireStateLock(machine.stateDir, {
      staleMs: 30_000,
      onCompromised: compromised,
      log: message => { ctx.logger.warn('dsh-superagent: %s', message) },
    })
    this.releaseLock = async () => { stateLock.release() }
    let opened: Store | undefined
    try {
      const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
      const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
      this.usage = new UsageMeter({ load: () => store.get(KV.runtime.usage), save: value => store.set(KV.runtime.usage, value) })
      const setup = this.setup = new Setup({
        settings: () => this.store.settings(), context: ctx, machine, lifetime: this.lifetime, restart })
      const deployed = () => environmentOf({ deployment: runtime.effectiveDeployment(), sources: this.sources, settings: store.settings() })
      const feishu = () => setup.configured() && !!setup.deployment.feishu
      const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu)
      const masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
      this.masterCurrent = masterId
      this.masterPrevious = store.get(KV.runtime.masterPrevious) ?? []
      store.set(KV.runtime.masterId, masterId)
      const commands = this.commands = new Commands(() => runtime.effectiveDeployment(), () => setup.commandEnvironment, this.lifetime)
      const board = this.board
      const effects = this.effects = new Effects(store, board)
      const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
        // Sync source member lists once startup completes when a source plugin loads dynamically.
        if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
          .catch(() => { /* sync() records its failure in health. */ })
        return () => {}
      })
      const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
      const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
      const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
      this.versions = new VersionTracker(machine.stateDir)
      const resources: ResourceHost = { store, pages: new TextCache(4_000_000), prompts, commands,
        get masterId() { return runtime.masterId }, context: ctx,
        promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
        feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link }
      const sessions = this.sessions = new Sessions({ context: ctx, store, prompts, effects, health: board.claim('models'),
        get masterId() { return runtime.masterId },
        lifetime: this.lifetime, usage: this.usage,
        closing: () => this.closing(), environment,
        tools: (agent, ticket) => ticket ? executorTools(this.toolHost, ticket) : mainTools(this.toolHost, agent),
        divisionTools: (agent, taskId, divisionId) => this.divisions.divisionTools(agent, taskId, divisionId),
        observeModelCall: (sessionId, call) => this.divisions.observeModelCall(sessionId, call) })
      const archiveHealth = board.claim('archive')
      this.relay = new SessionRelay({ context: ctx, store, sessions, coordinatorCwd: machine.stateDir,
        report: (detail, state = 'ready') => archiveHealth.set({ state, detail, at: now() }),
        resumeDivisions: () => this.divisions.resume(),
        // One place decides which Session the coordinator runs on, so a handover is visible to every reader at once.
        setMaster: to => {
          this.masterPrevious = [...this.masterPrevious.filter(id => id !== to), this.masterCurrent]
          this.masterCurrent = to
          store.set(KV.runtime.masterPrevious, this.masterPrevious)
          store.set(KV.runtime.masterId, to)
        } })
      this.divisions = new DivisionCoordinator({ context: ctx, store, sessions, relay: this.relay, commands,
        get outbox() { return runtime.outbox },
        get masterId() { return runtime.masterId }, coordinatorCwd: machine.stateDir,
        report: (detail, state = 'ready') => archiveHealth.set({ state, detail, at: now() }) })
      // Archiving covers every decorated Session, subagents and division sessions included.
      this.archiver = new ContextArchiver({ context: ctx, managed: () => sessions.archivable(),
        budget: () => {
          const b = store.settings().budget
          return { enabled: b.archiveEnabled, percent: b.archivePercent, ...(b.archiveMode ? { archiveMode: b.archiveMode } : {}),
            ...(b.relayMinTurns !== undefined ? { relayMinTurns: b.relayMinTurns } : {}),
            cooldownMs: (b.archiveCooldownSeconds ?? 180) * 1000 }
        },
        chatRelay: (sessionId, percent) => this.relay.moveChatSession(sessionId, percent),
        isCoordinator: id => id === this.masterCurrent || sessions.isChatCoordinator(id),
        isPlainChat: id => sessions.isPlainChat(id),
        superseded: id => this.relay.superseded(id),
        isChatCoordinator: id => id !== this.masterCurrent && sessions.isChatCoordinator(id),
        turnCount: id => {
          const agent = this.ctx.agents.get(id as SessionId)
          if (!agent) return 0
          return agent.session.snapshotEvents().filter(e => e.type === 'user/message' || e.type === 'assistant/message').length
        },
        steer: (id, requestId, text) => sessions.prompt(id, requestId, text, 'steer'),
        report: (detail, state = 'ready') => archiveHealth.set({ state, detail, at: now() }),
        // A Session maps back to its ticket through the recorded owner, never by slicing its name: a handed-over
        // Session's name carries a generation suffix that a slice would read as part of the ticket ID.
        ticketOf: session => ticketOfSession(store, session),
        // The move itself lives in `SessionRelay`: resumable, refused while state would be lost, committed once.
        relay: (ticketId, fromSession, percent) => this.relay.move(ticketId, fromSession, percent),
        // The main coordinator is a Session too, and it reaches the same threshold. Moving it is a different move: it
        // owns no ticket, so it is handed over by the coordinator relay below rather than through the ticket machinery.
        masterRelay: (fromSession, percent) => this.relay.moveCoordinator(fromSession, percent),
        isMaster: session => session === this.masterCurrent,
        divisionOf: session => sessions.divisionOf(session),
        divisionRelay: (taskId, divisionId, fromSession, percent) => this.relay.moveDivision(taskId, divisionId, fromSession, percent),
        isSubagent: session => sessions.isSubagent(session),
        subagentRelay: (fromSession, percent) => this.relay.moveSubagent(fromSession, percent) })
      this.recovery = new TurnResumeGuard({ store,
        sessions: { prompt: (sessionId, requestId, text, mode) => sessions.prompt(sessionId, requestId, text, mode === 'steer' ? 'steer' : 'queue') },
        context: ctx,
        report: (detail, state = 'ready') => archiveHealth.set({ state: state === 'error' ? 'error' : 'ready', detail, at: now() }) })
      this.sessionArchive = new SessionArchiveJanitor({ context: ctx, store,
        enabled: () => store.settings().budget.autoArchiveSessions ?? true,
        report: (detail, state = 'ready') => archiveHealth.set({ state: state === 'error' ? 'error' : 'ready', detail, at: now() }) })
      sessions.autoArchiveJanitor = this.sessionArchive
      const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
      this.settings = new Settings({ store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
        sourceHost: this, setup, requestPass: () => { this.passes.request() }, requestReview: ticket => this.executor.review(ticket) })
      this.executor = new DshExecutor({ context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
        lifetime: this.lifetime, sessions, divisions: this.divisions, budgetExceeded: () => this.usage.exceeded(store.settings().budget.dailyTokens), closing: () => this.closing(), paused: () => this.paused(), environment, spawnEnvironment: () => setup.spawnEnvironment, sourceLink: link,
        repliedTo: trigger => repliedTo({ store, sources }, trigger) })
      this.assessor = new MasterAssessor({ get engine() { return runtime.engine }, commands, get deployment() { return runtime.effectiveDeployment() }, effects,
        settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
        deliver: (id, text) => sessions.prompt(runtime.masterId, id, text, 'steer'), candidateCard: candidate => candidateCard(links, candidate) })
      // Let the division coordinator and relay reach the janitor (both are constructed earlier in `this`).
      this.divisions.setSessionArchive?.(this.sessionArchive)
      this.relay.setSessionArchive?.(this.sessionArchive)
      const outbox = this.outbox = new Outbox({ store, effects, sources, commands, paused: () => this.paused(),
        onSettled: (id, status, outcome) => this.divisions.syncDraftWithOutboxReceipt(id, status, outcome) })
      const { assessor, executor } = this
      const policy = () => settingsPolicy(store.settings(), sources)
      const engine = this.engine = new Engine({ repo: store, scope: sources, policy, assessor, executor, reviewEnabled: () => store.settings().executor.reviewEnabled,
        outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), emit: event => {
          // Notify the main Session only about domain events it did not initiate itself.
          const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
          if (notice) sessions.notify(...notice)
          // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
          // and of one for an ended ticket once it resumes, unless it routed the message there itself.
          const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
          const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
          if (followup) sessions.relay(followup.id, followup.text)
          // Notify the ticket's conversations whenever it ends via a pull request.
          const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
          if (ended && setup.configured()) {
            const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
            for (const message of pullEndNotices(ended, request, setup.deployment.repository)) outbox.send(message)
          }
        } })
      // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
      const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
      const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
      const passes = this.passes = new Passes({ engine: { receive: trigger => engine.receive(trigger), evaluateDue }, effects,
        health: this.runtimeHealth, lifetime: this.lifetime, paused: () => this.paused(), closing: () => this.closing() })
      this.sourceDeps = { store, engine, outbox, commands, sources, get ready() { return runtime.ready },
        get deployment() { return runtime.effectiveDeployment() }, configured: () => setup.configured(),
        get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger) }
      this.panelConnect = new PanelConnect({
        context: ctx, store, sources, machine,
        reloadSetup: () => setup.reload(store.settings()),
        saveSource: async (id, value) => {
          await runtime.settings.save(`source:${id}`, value, store.blockRevision(`source:${id}`), 'panel')
        },
      })
      this.toolHost = { context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
        divisions: this.divisions,
        get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
        requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
        quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } } }
      this.ready = this.initialize()
    } catch (error) {
      // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
      try { opened?.close() } finally { stateLock.release() }
      throw error
    }
  }
  get health(): Readonly<Record<string, Health>> { return this.board.all }
  /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
  get lifetime(): AbortSignal { return this.stopped.signal }
  context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
  /** Resolved deployment; throws while waiting for setup (`!configured()`). */
  get deployment(): Deployment { return this.effectiveDeployment() }
  configured(): boolean { return this.setup.configured() }
  get setupProblem(): SetupProblem | undefined { return this.setup.problem }
  /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
  get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
  links(): LinkTarget {
    const resolved = this.setup.configured() ? this.setup.deployment : undefined
    const links = resolved ? { repository: resolved.repository, ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
    return channel => this.sources.link(channel, links)
  }
  ticketEnvironment(ticket: Ticket): Variable[] {
    const trigger = sourceTrigger(this, ticket)
    return ticketEnvironment({ deployment: this.effectiveDeployment(), sources: this.sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
  }
  /** Resolved deployment, or a safe inert one when GitHub is not configured so non-GitHub code never crashes on it. */
  effectiveDeployment(): Deployment {
    if (this.setup.configured()) return this.setup.deployment
    const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, isolateEnvironment } = this.machine
    return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs, isolateEnvironment,
      repository: '', github: { cli: '', login: '', noreply: '' } }
  }
  checkSetup(): void { this.setup.check() }
  receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
  idle(): Promise<void> { return this.passes.idle() }
  pump(): Promise<void> { return this.passes.pump() }
  sendReplies(): Promise<void> { return this.outbox.sent() }
  private closing(): boolean { return this.closingFlag }
  /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
  private paused(): boolean { return this.store.settings().paused }
  private async initialize(): Promise<void> {
    // Register management HTTP routes and session decorators before external-source setup completes so operators can
    // fix setup problems in the UI AND immediately use interactive workspace auto-division ("Super Agent · 自动分工协调").
    // Mount management HTTP routes inside an optional service sub-scope: `ctx.inject` resolves whenever `webServer`
    // exists (web profiles) and simply stays pending in headless profiles without blocking plugin activation.
    this.ctx.inject(['webServer'], webCtx => {
      webCtx.effect(() => registerHttp(webCtx, this.httpHost()))
    })
    this.sessions.install()
    // Run setup best-effort, then ALWAYS start the executor, passes, effects and main session. GitHub is only one of
    // seven entrypoints; an unconfigured `gh` login must never stop QQ, mail or workspace tickets from running.
    const setupOk = await this.setup.run(this.store.settings())
    if (!setupOk) this.runtimeHealth.set({ ...health('paused', 'setupPending'), detail: 'GitHub setup incomplete; other channels are running', at: now() } as Parameters<typeof this.runtimeHealth.set>[0])
    this.executor.install()
    try { await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator') }
    catch (error) { this.ctx.logger.warn('dsh-superagent: main session could not be created: %s', String(error)) }
    // The superseded-Session routes are derived from the committed relay records, so they are rebuilt from the store
    // before anything can deliver input: a restart that dropped them would reopen the hole where a message typed into a
    // moved-away window is lost or starts a second turn on work that already moved.
    this.relay.restoreRoutes()
    this.disposers.push(this.relay.install())
    const recoveryPlan = this.recovery.assessAtStartup()
    this.recovery.start()
    this.disposers.push(this.ctx.on('session/event', (session, event) => {
      try { this.recovery.observe(session.id, event as { type: string; data?: unknown }) } catch { /* marker writes must never break event fanout */ }
    }))
    if (recoveryPlan.action !== 'defer') await this.relay.resume()
    for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
    // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
    if (this.closing()) return
    this.passes.start()
    this.effects.start()
    this.archiver.start()
    this.divisions.startScheduler()
    if (recoveryPlan.action === 'defer') {
      // The previous process died during startup/recovery before its settle window: hold off the bulk restore of
      // interrupted workers, relays and divisions for the backoff window, while keeping the panel, HTTP routes,
      // channel intake and effect queue fully alive. If this run survives until the timer fires, restore once and
      // restart the settle clock. `timer.unref` + `disposers` ensure it never outlives a normal shutdown.
      const deferMs = recoveryPlan.deferMs
      this.runtimeHealth.set({ state: 'ready', detail: `Orchestrator is ready; crash-loop backoff delayed work recovery by ${Math.round(deferMs / 1000)}s`, at: now() })
      let deferred: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
        deferred = undefined
        if (this.closing()) return
        this.recovery.start()
        this.executor.resume()
        void this.relay.resume().catch(() => {})
        void this.divisions.resume().catch(() => {})
        this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
      }, deferMs)
      deferred.unref?.()
      this.disposers.push(() => { if (deferred !== undefined) clearTimeout(deferred) })
      return
    }
    this.executor.resume()
    void this.divisions.resume().catch(() => {})
    this.runtimeHealth.set({ state: 'ready', detail: 'Orchestrator is ready', at: now() })
  }
  /** Live model + reasoning effort per active session, read from each session's latest model selection or request header. */
  liveModelsSnapshot(): { sessions: { id: string; label: string; kind: string; provider: string; model: string; reasoningEffort?: string }[] } {
    const sessions = this.sessions
    const out: { id: string; label: string; kind: string; provider: string; model: string; reasoningEffort?: string }[] = []
    const push = (id: string, label: string, kind: string) => {
      const model = sessions.sessionModel(id)
      if (!model) return
      out.push({ id, label, kind, provider: model.provider, model: model.model, ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}) })
    }
    for (const plan of this.divisions?.list() ?? []) {
      for (const div of plan.divisions) {
        if (div.sessionId) push(div.sessionId, div.title, 'division')
      }
      if (plan.review?.sessionId) push(plan.review.sessionId, `复查 R${plan.review.round}`, 'review')
    }
    push(this.masterId, '主协调会话', 'orchestrator')
    for (const ticket of this.store.tickets.open()) {
      const workerSession = this.ctx.sessionController
      void workerSession
      // Find worker session id from bindings via ticketOfSession in sessions
      for (const binding of sessions.listWorkersForTicket?.(ticket.id) ?? []) push(binding, ticket.title, 'worker')
    }
    return { sessions: out }
  }
  private httpHost(): HttpHost {
    const runtime = this
    const { store, sources, prompts, sessions, settings, engine, executor, health, machine, ready, sourceLinks, setup, passes, versions, divisions } = this
    return { store, sources, prompts, sessions, settings, engine, executor, effects: this.effects, health, machine,
      get masterId() { return runtime.masterId }, ready, sourceLinks, versions, divisions,
      get deployment() { return runtime.effectiveDeployment() },
      get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
      get recovery() { return runtime.recovery },
      configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
      checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
      panelConnect: this.panelConnect,
      liveModels: () => this.liveModelsSnapshot() }
  }
  /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
  stop(): Promise<void> { return this.stopping ??= this.shutdown() }
  private async shutdown(): Promise<void> {
    this.closingFlag = true; const passes = this.passes.stop(); const archive = this.archiver.stop(); this.divisions.stopScheduler(); this.stopped.abort()
    this.outbox.dispose?.()
    // A deliberate, graceful stop is not a crash: mark the run settled so the next start never applies crash-loop backoff.
    try { this.recovery.markHostSettled(); this.recovery.stop() } catch { /* best-effort during shutdown */ }
    try {
      this.assessor.stop()
      // Every main-coordinator generation still loaded is stopped, not only the current one: an old window that is
      // still open must not keep running turns on work that has moved.
      const divisionIds = this.divisions.list().flatMap(plan => [
        ...plan.divisions.flatMap(div => [div.sessionId, ...div.previousSessions]),
        ...(plan.review ? [plan.review.sessionId] : []),
      ])
      const ids = [this.masterCurrent, ...this.masterPrevious, ...this.store.tickets.list().map(ticket => sessionOf(this.store, ticket.id)), ...divisionIds]
      const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
      for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
      await Promise.allSettled([passes, archive, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
      // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
      await this.executor.shutdown()
      this.executor.dispose()
      this.sessions.dispose()
      for (const dispose of this.disposers.reverse()) dispose()
      await this.ctx.sessionPersistence.flush()
    } finally {
      // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
      this.setup.restore()
      try { this.store.close() } finally {
        const unreleased = (error: unknown) => { this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
          String(error)) }
        await this.releaseLock?.().catch(unreleased)
      }
    }
  }
}
