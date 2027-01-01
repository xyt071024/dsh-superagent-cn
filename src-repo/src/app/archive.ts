/**
 * 上下文自动归档：按「这一轮会话的上下文占了窗口多少」决定何时归档、把活交接给新的上下文继续。
 *
 * 为什么需要它：一个工单可能跑几十轮，父会话拆出去的子会话也可能各自跑到窗口满。DSH 自带的
 * `compaction-basic` 按**固定比例**触发，而真正要的是「我设 65% 就 65%」。
 * 这里只做**可配置比例的触发、摘要超限恢复、保留工具结果后的有效压缩判定与归档后的交接**：
 *
 * 1. 每 15 秒量一次本插件管理的每个 Session 的上下文压力（`ctx.tokenMeter`）。
 * 2. 超过 `budget.archivePercent` 就对那个会话触发一次归档。
 * 3. 常规归档走宿主的 `ctx.compaction.compactNow` —— 它把已应答历史压成检查点，并在检查点里保留近期对话与工具调用结果。
 * 4. 摘要请求因上下文超限或摘要未能短于原文而失败时（借鉴 DSH 0.4 `context-overflow` 恢复链）：
 *    先用宿主自带的 `toolResultPruner.pruneSession` 对超长工具输出剪中段（保留首尾），再重试 `compactNow`；
 *    若仍然失败，则回退到既有接力路径（把工单/协调会话/分工会话移到新窗口），不做无限重试。
 * 5. 有效压缩判定不再要求单次降幅必须 ≥1%（保留近期工具结果后单次降幅常常小于 1%）：只要宿主返回了真实的压缩回执
 *    （非空且带压缩 ID 或被替换的节点/Token 数），且压力确有下降，即视为有效归档；只有宿主返回空回执且压力纹丝不动
 *    或更高时，才记为「压缩未降压」并阻止对空闲会话反复唤醒。
 * 6. 普通聊天原地压缩静默完成，绝不 steer 唤醒用户聊天。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** 只取 `ctx.tokenMeter` 用得到的那一个方法，避免为一个类型多背一个 peer 依赖。 */
interface Meter {
  contextPressure(session: Agent['session']): { pressureTokens?: number; projectedTokens?: number; contextWindow?: number }
}
/** 只取 `ctx.compaction` 用得到的那一个方法。 */
interface Compaction {
  compactNow(agent: unknown, signal: AbortSignal): Promise<unknown>
}
/** 宿主 `@deepseek-ai/dsh-compaction-tool-result-pruner` 提供的服务（可选存在）。 */
interface ToolResultPruner {
  pruneSession(session: Agent['session']): { pruned: readonly unknown[]; charsRemoved: number }
}

/** 归档动作的依赖，全部从宿主取。 */
export interface ArchiverHost {
  readonly context: Context
  /** 受管理的 Session（主会话与各工单会话），由 `Sessions` 维护。 */
  managed(): readonly { id: string; agent: Agent }[]
  /** 当前设置里的归档配置。 */
  budget(): { percent: number; enabled: boolean; archiveMode?: 'compact' | 'hybrid' | 'always'; relayMinTurns?: number; cooldownMs?: number }
  /** Hand a non-ticket chat (ordinary or chat-coordinator) session to a fresh top-level session in the same workspace. */
  chatRelay?(sessionId: string, percent: number): Promise<{ moved: string } | { refused: string }>
  /** True when a session is a coordinator (ticket router main session or interactive coordinator) that has its own relay. */
  isCoordinator?(session: string): boolean
  isPlainChat?(session: string): boolean
  isChatCoordinator?(session: string): boolean
  /** Count user/assistant turns in this session so `hybrid` mode knows whether it is a long-running session. */
  turnCount?(session: string): number
  /** 归档完成后把交接文本交给该 Session，以 steer 投递。 */
  steer(id: string, requestId: string, text: string): Promise<void>
  /** True when a session has already handed over to a newer session; superseded windows must not be compacted or relayed again. */
  superseded?(session: string): boolean
  /** 归档结果写进健康面板，让人在界面上看得到。 */
  report(detail: string, state?: 'ready' | 'error'): void
  /**
   * Move a ticket's work from its current Session to a fresh one.
   *
   * Called instead of compaction when the Session belongs to a ticket and the operator asked for a handover rather
   * than an in-place shrink. Returns the Session the ticket is committed to afterwards, or the reason it stayed put —
   * a running Team, undelivered input, an unreadable transcript, or a ticket whose Session is not the one this
   * archiver measured. A refusal is not an error: the caller keeps the old Session alive and reports the reason, and
   * this archiver then compacts in place, which creates no Session.
   */
  relay?(ticketId: string, fromSession: string, percent: number): Promise<{ moved: string } | { refused: string }>
  /**
   * Hand the main coordinator's work to a fresh Session; the same contract as `relay`, without a ticket.
   *
   * The operator's rule is that *every* Session continues in a new one at the threshold, and the main Session used
   * to be the single exception: it had no ticket, so `relay` was never called for it and it only ever compacted in
   * place. Absent on a host that predates this, in which case the main Session compacts as before.
   */
  masterRelay?(fromSession: string, percent: number): Promise<{ moved: string } | { refused: string }>
  /** Whether a managed Session is the main coordinator, which is moved by `masterRelay` rather than by its ticket. */
  isMaster?(session: string): boolean
  /** Map a managed Session back to its ticket, or `undefined` for the main Session. */
  ticketOf(session: string): string | undefined
  /** 独立分工会话（M07）到所属任务和分工的映射，超阈值时优先走分工接力。 */
  divisionOf?(session: string): { taskId: string; divisionId: string } | undefined
  divisionRelay?(taskId: string, divisionId: string, fromSession: string, percent: number): Promise<{ moved: string } | { refused: string }>
  /** 子会话（M06）达阈值时走保留父子关系、模型槽与共享状态的接力路径。 */
  isSubagent?(session: string): boolean
  subagentRelay?(fromSession: string, percent: number): Promise<{ moved: string } | { refused: string }>
}

const TICK_MS = 15_000
const STOP_TIMEOUT_MS = 10_000
const ARCHIVE_TIMEOUT_MS = 120_000
/** 同一个 Session 两次归档之间至少隔这么久，避免刚压下去又被量上来时反复触发。 */
const COOLDOWN_MS = 120_000

/**
 * 判断一次 `compactNow` 抛出的错误是否属于「摘要输入放不下/摘要不够短」——这类错误可以通过先修剪超长工具输出再重试恢复。
 * 取消、宿主关闭、超时与权限/鉴权错误一律不算可恢复超限，绝不重试放大故障。
 */
export function isRecoverableSummaryLimitError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false
  const text = collectErrorText(error)
  if (!text) return false
  if (/\b(cancelled|canceled|aborted|abort|busy)\b/i.test(text) && !/context|token|summary/i.test(text)) return false
  if (/\b(401|403|unauthorized|forbidden|invalid.*api.*key|authentication)\b/i.test(text)) return false
  return /COMPACTION_SUMMARY_TOO_LARGE|CONTEXT_WINDOW_EXCEEDED|context[_ -](window[_ -])?(exceeded|overflow|length|limit)|maximum context length|prompt is too long|input.*too (large|long)|request (entity )?too large|\b413\b|summary is not smaller than/i.test(text)
}

function collectErrorText(error: unknown, depth = 0): string {
  if (depth > 4 || error === null || error === undefined) return ''
  if (typeof error === 'string') return error
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code
    return [code ? String(code) : '', error.message, collectErrorText((error as Error & { cause?: unknown }).cause, depth + 1)].filter(Boolean).join(' ')
  }
  if (typeof error === 'object') {
    const record = error as Record<string, unknown>
    return [typeof record.code === 'string' ? record.code : '', typeof record.message === 'string' ? record.message : '',
      collectErrorText(record.cause, depth + 1)].filter(Boolean).join(' ')
  }
  return String(error)
}

/**
 * 判断宿主返回的非空结果是否携带了真实替换证据（区别于测试桩或空转返回的 `{}`）。
 * 宿主 `CompactionResult` 在 0.2.2 与 0.4 都含 `compactionId` / `shadowedSeqs` / `shadowedTokenCount` / `shadowedRange`。
 */
export function hasCompactionEvidence(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const r = result as Record<string, unknown>
  if (typeof r.compactionId === 'string' && r.compactionId.length > 0) return true
  if (Array.isArray(r.shadowedSeqs) && r.shadowedSeqs.length > 0) return true
  if (typeof r.shadowedTokenCount === 'number' && r.shadowedTokenCount > 0) return true
  const range = r.shadowedRange as { start?: unknown; end?: unknown } | undefined
  if (range && typeof range.start === 'number' && typeof range.end === 'number') return true
  return false
}

/**
 * 周期检查每个受管 Session 的上下文占比，超过配置值就归档并交接。
 * `start()` 挂 `setInterval`；`stop()` 取消正在运行的操作，最多等待 10 秒。
 */
export class ContextArchiver {
  private timer?: ReturnType<typeof setInterval>
  private running?: Promise<void>
  private readonly stopping = new AbortController()
  private stopped = false
  /** 每个 Session 上次归档的时刻，用于冷却。 */
  private readonly last = new Map<string, number>()
  /** 正在归档的 Session，避免同一轮重复进入。 */
  private readonly busy = new Set<string>()
  private readonly pending = new Set<Promise<void>>()
  /** A compaction that did not reduce pressure must not repeatedly wake an idle worker. */
  private readonly unchanged = new Map<string, number>()

  constructor(private readonly host: ArchiverHost) {}

  start(): void {
    if (this.stopped || this.timer) return
    this.timer = setInterval(() => { void this.tick() }, TICK_MS)
    // 不因为一个定时器把宿主进程撑住不退出。
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    clearInterval(this.timer)
    this.stopping.abort()
    const running = Promise.allSettled([...(this.running ? [this.running] : []), ...this.pending])
    if (!this.running && this.pending.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      running.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS) }),
    ]).finally(() => { clearTimeout(timer) })
    if (!settled) this.host.report('Archive did not stop after cancellation; host compaction is still running', 'error')
  }

  /** Serializes checks and waits for any active compaction to settle before stopping. */
  private lastCooldownMs(): number { return this.lastCooldownValue ?? COOLDOWN_MS }
  private lastCooldownValue?: number

  tick(): Promise<void> {
    const config = this.host.budget()
    if (!config.enabled || this.running || this.stopped) return Promise.resolve()
    this.lastCooldownValue = config.cooldownMs ?? COOLDOWN_MS
    const running = this.check(config.percent)
    this.running = running
    return running.finally(() => { if (this.running === running) this.running = undefined })
  }

  private async check(percent: number): Promise<void> {
    for (const { id, agent } of this.host.managed()) {
      if (this.stopped) break
      // Once a session has handed over to a successor it is history: compacting it or relaying it again would fork a branch.
      if (this.host.superseded?.(id)) continue
      if (agent.status !== 'idle' || this.busy.has(id)) continue
      const cooldown = this.lastCooldownMs()
      if (Date.now() - (this.last.get(id) ?? 0) < cooldown) continue
      // Compaction is normally isolated in the agent preset, not in the host's root context.
      const meter = (agent.ctx.get('tokenMeter') ?? this.host.context.get('tokenMeter')) as Meter | undefined
      const compaction = (agent.ctx.get('compaction') ?? this.host.context.get('compaction')) as Compaction | undefined
      if (!meter || !compaction) {
        this.host.report(`${id}: archive unavailable — missing ${!meter ? 'tokenMeter' : 'compaction'}`, 'error')
        continue
      }
      const share = this.share(meter, agent)
      if (share === undefined) continue
      if (share * 100 < percent) { this.unchanged.delete(id); continue }
      const previous = this.unchanged.get(id)
      if (previous !== undefined && Math.abs(share - previous) < 0.05) continue
      await this.archive(id, agent, compaction, meter, share)
    }
  }

  /** 当前上下文占窗口的比例；取不到窗口或压力时返回 undefined（不猜）。 */
  private share(meter: Meter, agent: Agent): number | undefined {
    try {
      const { pressureTokens, projectedTokens, contextWindow } = meter.contextPressure(agent.session)
      if (!contextWindow || contextWindow <= 0) return undefined
      // projectedTokens 是「下一次请求会花多少」，比 pressureTokens 更贴近即将发生的事，优先用它。
      const used = projectedTokens ?? pressureTokens
      return used === undefined ? undefined : used / contextWindow
    } catch { return undefined }
  }

  private pruner(agent: Agent): ToolResultPruner | undefined {
    try {
      return (agent.ctx.get('toolResultPruner') ?? this.host.context.get('toolResultPruner')) as ToolResultPruner | undefined
    } catch { return undefined }
  }

  /**
   * 先常规压缩；遇到摘要放不下/不够短时，借鉴 DSH 0.4 `context-overflow` 分支：先对超长工具输出剪中段
   *（保留头尾、完整工具调用配对不破坏），再重试一次 `compactNow`。
   * 返回 `{ result }` 或 `{ error }`，不向上抛异常打断其他会话的归档。
   */
  private async compactWithRecovery(id: string, agent: Agent, compaction: Compaction, signal: AbortSignal): Promise<{ result: unknown } | { error: unknown }> {
    const target = { session: agent.session, runMaintenance: agent.runMaintenance.bind(agent) }
    try {
      return { result: await compaction.compactNow(target, signal) }
    } catch (firstError) {
      if (signal.aborted || !isRecoverableSummaryLimitError(firstError, signal)) return { error: firstError }
      const pruner = this.pruner(agent)
      let charsRemoved = 0
      if (pruner && typeof pruner.pruneSession === 'function') {
        try {
          const pruned = pruner.pruneSession(agent.session)
          charsRemoved = pruned?.charsRemoved ?? 0
        } catch (pruneError) {
          this.host.report(`${id}: tool-result pruning before archive retry failed (${String(pruneError)}); retrying compaction directly`, 'ready')
        }
      }
      if (signal.aborted) return { error: firstError }
      try {
        const second = await compaction.compactNow(target, signal)
        if (second !== null || charsRemoved > 0) {
          this.host.report(`${id}: summary hit a size limit; pruned oversized tool output (${charsRemoved} chars) and ${second !== null ? 'archived on retry' : 'cleared pressure headroom'}`, 'ready')
        }
        return { result: second }
      } catch (secondError) {
        return { error: secondError }
      }
    }
  }

  /** 压缩确实替换了历史、但因保留近期工具结果而压力仍在阈值之上时，尝试把会话交接到新窗口（只尝试一次，不循环）。 */
  private async tryReliefRelay(id: string, before: number): Promise<string | undefined> {
    try {
      const ticketId = this.host.ticketOf(id)
      if (ticketId !== undefined && this.host.relay) {
        const answer = await this.host.relay(ticketId, id, before)
        if ('moved' in answer && answer.moved) return answer.moved
      }
      const division = ticketId === undefined ? this.host.divisionOf?.(id) : undefined
      if (division && this.host.divisionRelay) {
        const answer = await this.host.divisionRelay(division.taskId, division.divisionId, id, before)
        if ('moved' in answer && answer.moved) return answer.moved
      }
      if (ticketId === undefined && this.host.isMaster?.(id) && this.host.masterRelay) {
        const answer = await this.host.masterRelay(id, before)
        if ('moved' in answer && answer.moved) return answer.moved
      }
    } catch { /* A relief relay refusal leaves the session on its compacted history; never throw here. */ }
    return undefined
  }

  private async archive(id: string, agent: Agent, compaction: Compaction, meter: Meter, before: number): Promise<void> {
    this.busy.add(id)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.stopping.signal])
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopWait!: () => void
    const interrupted = new Promise<void>(resolve => {
      stopWait = resolve
      signal.addEventListener('abort', stopWait, { once: true })
      if (signal.aborted) resolve()
      timer = setTimeout(() => {
        this.host.report(`${id}: archive timed out; cancellation requested`, 'error')
        controller.abort()
      }, ARCHIVE_TIMEOUT_MS)
    })
    // Keep the session busy until the host actually settles, including if it ignores cancellation.
    const task = (async () => {
      try {
        const cfg = this.host.budget()
        const mode = cfg.archiveMode ?? 'hybrid'
        const isPlain = this.host.isPlainChat?.(id) ?? false
        const isChatCoord = this.host.isChatCoordinator?.(id) ?? false
        const isChatLike = isPlain || isChatCoord
        const turns = this.host.turnCount ? this.host.turnCount(id) : 0
        const minTurns = cfg.relayMinTurns ?? 20
        if (isChatLike && (mode === 'compact' || (mode === 'hybrid' && turns < minTurns) || !this.host.chatRelay)) {
          await this.compactInPlaceShared(id, agent, compaction, meter, before, signal, true)
          return
        }
        if (isChatLike && this.host.chatRelay) {
          const answer = await this.host.chatRelay(id, before)
          if ('moved' in answer && answer.moved) {
            this.last.set(id, Date.now())
            this.unchanged.delete(id)
            this.host.report(`${id}: chat handed over to ${answer.moved} at ${Math.round(before * 100)}%`, 'ready')
            return
          }
          this.host.report(`${id}: no handover (${'refused' in answer ? answer.refused : 'unavailable'}); compacting chat in place`, 'ready')
          await this.compactInPlaceShared(id, agent, compaction, meter, before, signal, true)
          return
        }
        // A ticket with a live Team or undelivered input cannot be moved without losing state, so the host answers
        // `undefined` and this falls through to compaction — the old behaviour, still correct, just not a handover.
        const ticketId = this.host.ticketOf(id)
        // The main coordinator owns no ticket, so it is handed over through its own relay; without one it compacts
        // in place exactly as before. Checked first because a coordinator Session never has a ticket.
        if (ticketId === undefined && this.host.isMaster?.(id) && this.host.masterRelay) {
          const answer = await this.host.masterRelay(id, before)
          const moved = 'moved' in answer ? answer.moved : undefined
          if (moved !== undefined) {
            this.last.set(id, Date.now())
            this.unchanged.delete(id)
            this.host.report(`${id}: handed over to ${moved} at ${Math.round(before * 100)}%`, 'ready')
            return
          }
          this.host.report(`${id}: no handover (${'refused' in answer ? answer.refused : 'unavailable'}); compacting the main Session instead`, 'ready')
        }
        const division = ticketId === undefined ? this.host.divisionOf?.(id) : undefined
        if (division && this.host.divisionRelay) {
          const answer = await this.host.divisionRelay(division.taskId, division.divisionId, id, before)
          const moved = 'moved' in answer ? answer.moved : undefined
          if (moved !== undefined) {
            this.last.set(id, Date.now())
            this.unchanged.delete(id)
            this.host.report(`${id}: division relayed to ${moved} at ${Math.round(before * 100)}%`, 'ready')
            return
          }
          this.host.report(`${id}: no handover (${'refused' in answer ? answer.refused : 'unavailable'}); compacting division Session instead`, 'ready')
        }
        if (ticketId !== undefined && this.host.relay) {
          // The handover text is built from the old Session's own transcript and ticket, not from a fixed sentence: a
          // claim that history is attached is only true if something actually read that history.
          const answer = await this.host.relay(ticketId, id, before)
          const moved = 'moved' in answer ? answer.moved : undefined
          if (moved !== undefined) {
            this.last.set(id, Date.now())
            this.unchanged.delete(id)
            this.host.report(`${id}: relayed to ${moved} at ${Math.round(before * 100)}%`)
            return
          }
          // Saying why keeps the operator from reading a compaction as a handover: no new Session was created.
          this.host.report(`${id}: no handover (${'refused' in answer ? answer.refused : 'unavailable'}); compacting this Session instead, so no new Session was created`, 'ready')
        }
        if (ticketId === undefined && !division && !this.host.isMaster?.(id) && this.host.isSubagent?.(id) && this.host.subagentRelay) {
          const answer = await this.host.subagentRelay(id, before)
          const moved = 'moved' in answer ? answer.moved : undefined
          if (moved !== undefined) {
            this.last.set(id, Date.now())
            this.unchanged.delete(id)
            this.host.report(`${id}: subagent relayed to ${moved} at ${Math.round(before * 100)}%`, 'ready')
            return
          }
          this.host.report(`${id}: no handover (${'refused' in answer ? answer.refused : 'unavailable'}); compacting subagent Session instead`, 'ready')
        }
        await this.compactInPlaceShared(id, agent, compaction, meter, before, signal, false)
      } catch (error) {
        if (!signal.aborted) this.host.report(`${id}: archive failed — ${error instanceof Error ? error.message : String(error)}`, 'error')
      } finally { this.busy.delete(id) }
    })()
    this.pending.add(task)
    void task.finally(() => { this.pending.delete(task) })
    try { await Promise.race([task, interrupted]) }
    finally { clearTimeout(timer); signal.removeEventListener('abort', stopWait) }
  }

  private async compactInPlaceShared(id: string, agent: Agent, compaction: Compaction, meter: Meter, before: number, signal: AbortSignal, quiet = false): Promise<void> {
    const outcome = await this.compactWithRecovery(id, agent, compaction, signal)
    if (signal.aborted) return
    if ('error' in outcome) {
      // 摘要彻底放不下且剪工具输出也救不回来：对非普通聊天最后尝试一次新窗口接力（纯代码快照，不依赖 LLM 摘要）。
      if (!quiet && this.host.relay) {
        const moved = await this.tryReliefRelay(id, before)
        if (moved) {
          this.last.set(id, Date.now())
          this.unchanged.delete(id)
          this.host.report(`${id}: compaction summary exceeded capacity; handed work over to ${moved} instead`, 'ready')
          return
        }
      }
      this.unchanged.set(id, before)
      this.host.report(`${id}: archive failed — ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`, 'error')
      return
    }
    const result = outcome.result
    if (result === null) {
      this.unchanged.set(id, before)
      this.host.report(`${id}: archive was unavailable; waiting for a meaningful change before retrying`, 'error')
      return
    }
    const archivedAt = Date.now()
    const measured = this.share(meter, agent)
    const after = measured ?? 0
    const pressureDropped = measured !== undefined && measured < before
    // 真实压缩回执 + 压力确降：即使只降了不到 1%（保留近期工具结果时很常见），也算有效压缩，清除防重试标记。
    // 若压力没降但宿主明确报告替换了大段历史且会话不再高于阈值，同样视为有效；否则才是空转（如 `{}`）。
    const effective = pressureDropped || (hasCompactionEvidence(result) && measured !== undefined && measured * 100 < this.host.budget().percent)
    if (!effective) {
      this.unchanged.set(id, measured ?? before)
      this.host.report(`${id}: archive did not reduce context pressure; waiting for a meaningful change before retrying`, 'error')
      return
    }
    this.last.set(id, archivedAt)
    this.unchanged.delete(id)
    this.host.report(`${id}: archived at ${Math.round(before * 100)}%, now ${Math.round(after * 100)}%`, 'ready')
    // A user's chat only compacts its history; it must not send an uninvited turn (waking the model and posting a reply)
    // when the user has not typed anything. Workers and coordinators still get steered so they continue their work.
    if (quiet) return
    await this.host.steer(id, `archived:${id}:${archivedAt}`,
      `The earlier part of this Session was archived at ${Math.round(before * 100)}% of its context window `
      + `(now ${Math.round(after * 100)}%). It is summarised in this history, with recent tool calls and results kept in the checkpoint. `
      + `Carry on with the work in progress: do not restart from the beginning or redo steps that already finished.`)
  }
}
