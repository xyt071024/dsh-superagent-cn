/**
 * Durable turn markers and startup settle guard for SA's restart recovery, borrowing the model of the official
 * `@deepseek-ai/dsh-session-auto-resume` bundle: `settled` turns true only after a host run survives `settleMs`, and a
 * per-session marker survives while its latest turn is open so a crash can resume work without resuming finished turns.
 */
import { liveTicket, runningAssignment, type Ticket } from '../core/model.ts'
import { KV, type Key } from '../kv.ts'
import type { Store } from './store.ts'

/** Minimal session event shape `wasTurnInterrupted` reads from a session log or event stream. */
export interface TurnEventLike {
  type: string
  data?: unknown
}

/** Options controlling which cancellation reasons count as an interruption that should auto-resume. */
export interface TurnInterruptOptions {
  /**
   * Treat an explicit user stop (`agent.cancel({ kind: 'user' })`, logged as `aborted` with cause `user`) as an
   * interruption to resume. Defaults to false so stopping a worker or session on purpose does not auto-wake it.
   */
  includeUserCancel?: boolean
}

type ValueOf<K> = K extends Key<infer V> ? V : never
type TurnMarkerValue = ValueOf<ReturnType<typeof KV.sessions.turnMarker>>
type RecoveryValue = { settled: boolean; epoch: number; startedAt: string; lastRecoveryAt?: string; recoveries: number }
type MarkerKind = TurnMarkerValue['kind']

/** Result of inspecting the latest turn boundary of a session's event log. */
export interface TurnInterruptState {
  interrupted: boolean
  /** Latest turn number seen, or 0 when the log carries no turn events. */
  turn: number
  /** Normalized reason (`open`, `interrupted`, `completed`, `user-stop`, …) when a turn boundary was seen. */
  reason?: string
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null
const asTurnNumber = (data: unknown): number | undefined => {
  if (!isRecord(data)) return undefined
  const turn = data.turn
  return typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined
}

function userCause(reason: Record<string, unknown>): boolean {
  const inner = reason.reason
  return isRecord(inner) ? inner.kind === 'user' : reason.cause === 'user'
}

function kindOf(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason
  if (!isRecord(reason)) return undefined
  return typeof reason.kind === 'string' ? reason.kind : undefined
}

/**
 * Classify a `turn/end` reason (`string` or `{ kind }`, including DSH's nested `{ kind: 'aborted', reason: { kind } }`).
 * Returns `undefined` for non-`turn/end` reasons. Normal completions, `max-tokens`, `error` and `blocked` are settled.
 */
export function turnEndInterrupted(reason: unknown, options?: TurnInterruptOptions): { interrupted: boolean; label: string } {
  if (typeof reason === 'string') {
    if (reason === 'interrupted' || reason === 'cancelled') return { interrupted: true, label: reason }
    return { interrupted: false, label: reason }
  }
  if (!isRecord(reason)) return { interrupted: false, label: 'ended' }
  const kind = kindOf(reason) ?? 'ended'
  if (kind === 'interrupted' || kind === 'cancelled') return { interrupted: true, label: kind }
  if (kind === 'aborted') {
    const inner = isRecord(reason.reason) ? kindOf(reason.reason) : undefined
    if (inner === 'disposed' || inner === 'interrupted') return { interrupted: true, label: `aborted:${inner}` }
    if (userCause(reason)) {
      return options?.includeUserCancel
        ? { interrupted: true, label: 'aborted:user' }
        : { interrupted: false, label: 'aborted:user' }
    }
    // Parent stops, hooks, and legacy/unknown abort causes are deliberate cancellations unless disposed above.
    return { interrupted: false, label: inner ? `aborted:${inner}` : 'aborted' }
  }
  return { interrupted: false, label: kind }
}

/**
 * Inspect a session's event log and report whether its most recent turn was interrupted (open with no `turn/end`, or
 * ended with an interrupted reason). Sessions with no `turn/start` or `turn/end` events conservatively return
 * `interrupted: false` so already-finished or non-agent sessions are never woken on a guess.
 */
export function wasTurnInterrupted(
  session: { snapshotEvents(): readonly TurnEventLike[] },
  options?: TurnInterruptOptions,
): TurnInterruptState {
  const events = session.snapshotEvents()
  const turns = new Map<number, { open: boolean; reason?: unknown; label?: string }>()
  let lastTurn = 0
  for (const event of events) {
    if (event.type === 'turn/start') {
      const turn = asTurnNumber(event.data) ?? lastTurn + 1
      if (turn > lastTurn) lastTurn = turn
      turns.set(turn, { open: true })
    } else if (event.type === 'turn/end') {
      const turn = asTurnNumber(event.data) ?? (lastTurn || undefined)
      if (turn === undefined) continue
      if (turn > lastTurn) lastTurn = turn
      const reason = isRecord(event.data) ? event.data.reason : undefined
      const verdict = turnEndInterrupted(reason, options)
      turns.set(turn, { open: false, reason, label: verdict.label })
    }
  }
  if (!lastTurn || !turns.size) return { interrupted: false, turn: 0 }
  const latestTurn = Math.max(...turns.keys())
  const latest = turns.get(latestTurn)
  if (!latest) return { interrupted: false, turn: latestTurn }
  if (latest.open) return { interrupted: true, turn: latestTurn, reason: 'open' }
  const verdict = turnEndInterrupted(latest.reason, options)
  return { interrupted: verdict.interrupted, turn: latestTurn, reason: verdict.label }
}

interface AgentLike {
  status?: string
  session?: { snapshotEvents(): readonly TurnEventLike[] }
}

/** Host dependencies for `TurnResumeGuard`, wired by Runtime or supplied by tests. */
export interface AutoResumeHost {
  store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'atomic'> & {
    tickets?: { open(): Ticket[] }
  }
  sessions?: {
    prompt(sessionId: string, requestId: string, text: string, mode: string): unknown
  }
  context?: {
    agents?: {
      get(sessionId: string): AgentLike | undefined
    }
  }
  report?(detail: string, state?: string): void
  settleMs?: number
  now?(): number
}

const DEFAULT_SETTLE_MS = 60_000
const FIRST_DEFER_MS = 15_000
const MAX_DEFER_MS = 5 * 60_000
const OPEN_REPORTS = new Set(['waiting', 'ready', 'blocked', 'failed'])

function kindOfSession(host: AutoResumeHost, sessionId: string, explicit?: MarkerKind): { kind: MarkerKind; ticketId?: string } {
  if (explicit) return { kind: explicit }
  try {
    const owner = host.store.get(KV.sessions.owner(sessionId))
    if (owner !== undefined) return { kind: 'worker', ticketId: owner }
    if (host.store.get(KV.sessions.divisionOwner(sessionId)) !== undefined) return { kind: 'division' }
    if (host.store.get(KV.runtime.masterId) === sessionId) return { kind: 'master' }
  } catch { /* untyped or partial stores fall back to chat */ }
  if (sessionId.startsWith('worker-')) return { kind: 'worker' }
  return { kind: 'chat' }
}

/**
 * Owns SA's per-session durable turn markers (`KV.sessions.turnMarker`) and the host settle flag
 * (`KV.runtime.recovery`). Markers are written on `turn/start` and removed only when a turn ends settled or by a
 * deliberate user stop; startup assessment detects back-to-back unsettled startups and applies exponential backoff
 * instead of storming every interrupted session again.
 */
export class TurnResumeGuard {
  private readonly host: AutoResumeHost
  private readonly cache = new Map<string, { turn: number; open: boolean; reason?: string }>()
  private readonly turnsSeen = new Map<string, number>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private crashLoop = false
  private assessed = false

  constructor(host: AutoResumeHost) {
    this.host = host
  }

  private now(): number {
    return this.host.now?.() ?? Date.now()
  }

  private settleMsOf(explicit?: number): number {
    return explicit ?? this.host.settleMs ?? DEFAULT_SETTLE_MS
  }

  private markerKeys(): string[] {
    return this.host.store.keys(KV.sessions.turnMarker.prefix)
  }

  private readMarkers(): Map<string, TurnMarkerValue> {
    const result = new Map<string, TurnMarkerValue>()
    for (const key of this.markerKeys()) {
      const value = this.host.store.get(key as Key<TurnMarkerValue>)
      if (value && typeof value.sessionId === 'string') result.set(value.sessionId, value)
    }
    return result
  }

  /** Feed a `session/event` for `sessionId` into the durable turn-marker ledger. */
  observe(
    sessionId: string,
    event: TurnEventLike,
    meta?: { kind?: MarkerKind; title?: string; assignmentId?: string; ticketId?: string },
  ): void {
    if (this.stopped || !sessionId) return
    if (event.type === 'session/title') {
      const title = isRecord(event.data) && typeof event.data.title === 'string' ? event.data.title : undefined
      if (title !== undefined && this.host.store.get(KV.sessions.turnMarker(sessionId))) {
        const current = this.host.store.get(KV.sessions.turnMarker(sessionId))!
        this.host.store.set(KV.sessions.turnMarker(sessionId), { ...current, title })
      }
      return
    }
    if (event.type === 'turn/start') {
      const previous = this.cache.get(sessionId)
      const turn = asTurnNumber(event.data) ?? Math.max((this.turnsSeen.get(sessionId) ?? 0) + 1, (previous?.turn ?? 0) + 1)
      this.turnsSeen.set(sessionId, turn)
      if (previous?.open && previous.turn === turn && !meta) return
      const inferred = kindOfSession(this.host, sessionId, meta?.kind)
      const title = meta?.title ?? (isRecord(event.data) && typeof event.data.title === 'string' ? event.data.title : undefined)
      const ticketId = meta?.ticketId ?? inferred.ticketId
      const assignmentId = meta?.assignmentId
      const marker: TurnMarkerValue = {
        sessionId,
        turn,
        startedAt: new Date(this.now()).toISOString(),
        kind: inferred.kind,
        ...(title !== undefined ? { title } : {}),
        ...(ticketId !== undefined ? { ticketId } : {}),
        ...(assignmentId !== undefined ? { assignmentId } : {}),
      }
      this.cache.set(sessionId, { turn, open: true })
      this.host.store.set(KV.sessions.turnMarker(sessionId), marker)
      return
    }
    if (event.type !== 'turn/end') return
    const reason = isRecord(event.data) ? event.data.reason : undefined
    const verdict = turnEndInterrupted(reason)
    const turn = asTurnNumber(event.data) ?? this.turnsSeen.get(sessionId) ?? 0
    this.cache.set(sessionId, { turn, open: verdict.interrupted, reason: verdict.label })
    if (verdict.interrupted) {
      // Keep the durable marker for crash/restart recovery and note why it stayed open.
      const current = this.host.store.get(KV.sessions.turnMarker(sessionId))
      if (current) {
        if (current.reason !== verdict.label) this.host.store.set(KV.sessions.turnMarker(sessionId), { ...current, reason: verdict.label })
      } else {
        const inferred = kindOfSession(this.host, sessionId)
        this.host.store.set(KV.sessions.turnMarker(sessionId), {
          sessionId, turn, startedAt: new Date(this.now()).toISOString(), kind: inferred.kind, reason: verdict.label,
          ...(inferred.ticketId !== undefined ? { ticketId: inferred.ticketId } : {}),
        })
      }
      return
    }
    // Settled end (completed, max-tokens, error, blocked) or deliberate user stop: clear the marker once.
    if (this.host.store.get(KV.sessions.turnMarker(sessionId)) !== undefined) this.host.store.delete(KV.sessions.turnMarker(sessionId))
  }

  private writeRecovery(patch: Partial<RecoveryValue> & Pick<RecoveryValue, 'settled'>): RecoveryValue {
    const previous = this.host.store.get(KV.runtime.recovery)
    const next: RecoveryValue = {
      settled: patch.settled,
      epoch: patch.epoch ?? (previous?.epoch ?? 0) + (patch.settled ? 0 : 1),
      startedAt: patch.startedAt ?? previous?.startedAt ?? new Date(this.now()).toISOString(),
      recoveries: patch.recoveries ?? previous?.recoveries ?? 0,
      ...((patch.lastRecoveryAt ?? previous?.lastRecoveryAt) !== undefined
        ? { lastRecoveryAt: patch.lastRecoveryAt ?? previous?.lastRecoveryAt } : {}),
    }
    this.host.store.set(KV.runtime.recovery, next)
    return next
  }

  /** Arm the settle timer so `settled` flips back to true once `settleMs` passes without a new recovery start. */
  private armSettle(settleMs: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (!this.stopped) this.markHostSettled()
    }, settleMs)
    this.timer.unref?.()
  }

  /** Immediately mark the host settled and cancel any pending settle timer. */
  markHostSettled(): void {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
    const current = this.host.store.get(KV.runtime.recovery)
    this.writeRecovery({ settled: true, epoch: current?.epoch ?? 1 })
  }

  /**
   * Record that this host started unsettled and arm the settle timer (`settleMs`, default 60s). Preserves `recoveries`
   * counted by `assessAtStartup` so consecutive deferred starts keep their backoff budget.
   */
  start(options?: { settleMs?: number }): void {
    this.stopped = false
    const settleMs = this.settleMsOf(options?.settleMs)
    const current = this.host.store.get(KV.runtime.recovery)
    if (!this.assessed) {
      this.writeRecovery({ settled: false, epoch: (current?.epoch ?? 0) + 1, startedAt: new Date(this.now()).toISOString() })
    } else {
      this.writeRecovery({ settled: false, epoch: current?.epoch ?? 1 })
    }
    this.armSettle(settleMs)
  }

  /**
   * Read the previous run's `KV.runtime.recovery` before restoring work. A previous run that left `settled: false` and
   * started less than `2 * settleMs` ago (or just recorded a `lastRecoveryAt` right before dying) is treated as a crash
   * loop: `action: 'defer'` with an exponential `deferMs` and an incremented `recoveries` counter persisted unsettled.
   * Also returns the session IDs that still hold durable turn markers.
   */
  assessAtStartup(opts?: { settleMs?: number }): {
    previousSettled: boolean
    crashLoopSuspected: boolean
    action: 'resume' | 'defer'
    deferMs: number
    markers: string[]
  } {
    const settleMs = this.settleMsOf(opts?.settleMs)
    const now = this.now()
    const previous = this.host.store.get(KV.runtime.recovery)
    const previousSettled = previous?.settled ?? true
    let crashLoopSuspected = false
    let action: 'resume' | 'defer' = 'resume'
    let deferMs = 0
    let recoveries = previous?.recoveries ?? 0
    const epoch = (previous?.epoch ?? 0) + 1

    if (previous && !previous.settled) {
      const startedMs = Date.parse(previous.startedAt)
      const sinceStart = Number.isFinite(startedMs) ? now - startedMs : Number.POSITIVE_INFINITY
      const lastRecoveryMs = previous.lastRecoveryAt ? Date.parse(previous.lastRecoveryAt) : Number.NaN
      const quickAfterRecovery = Number.isFinite(lastRecoveryMs) && now - lastRecoveryMs < 2 * settleMs
      if (sinceStart < 2 * settleMs || quickAfterRecovery) {
        crashLoopSuspected = true
        action = 'defer'
        recoveries = (previous.recoveries ?? 0) + 1
        deferMs = Math.min(MAX_DEFER_MS, FIRST_DEFER_MS * 2 ** Math.min(recoveries - 1, 10))
      }
    }

    const next: RecoveryValue = {
      settled: false,
      epoch,
      startedAt: new Date(now).toISOString(),
      recoveries,
      ...(action === 'defer' ? { lastRecoveryAt: new Date(now).toISOString() } : {}),
    }
    this.host.store.set(KV.runtime.recovery, next)
    this.assessed = true
    this.crashLoop = crashLoopSuspected
    const markers = [...new Set(this.readMarkers().keys())].sort()
    return { previousSettled, crashLoopSuspected, action, deferMs, markers }
  }

  /** List running ticket assignments whose session has an open/interrupted turn or a persisted turn marker. */
  interruptedTicketAssignments(): Array<{ ticketId: string; assignmentId: string }> {
    const tickets = this.host.store.tickets?.open?.() ?? []
    const markers = this.readMarkers()
    const byTicket = new Map<string, TurnMarkerValue>()
    for (const marker of markers.values()) {
      if (marker.ticketId && !byTicket.has(marker.ticketId)) byTicket.set(marker.ticketId, marker)
    }
    const found: Array<{ ticketId: string; assignmentId: string }> = []
    for (const ticket of tickets) {
      if (!liveTicket(ticket)) continue
      const running = runningAssignment(ticket)
      if (!running) continue
      const sessionId = this.host.store.get(KV.sessions.relay(ticket.id))?.current
        ?? [...markers.values()].find(marker => marker.assignmentId === running.id)?.sessionId
        ?? `worker-${ticket.id}`
      const agent = this.host.context?.agents?.get(sessionId)
      const session = agent?.session
      const turnInterrupted = session ? wasTurnInterrupted(session).interrupted : false
      const marker = markers.get(sessionId) ?? byTicket.get(ticket.id)
      const reportSettled = !!running.report && OPEN_REPORTS.has(running.report.state)
        && !(running.deliveredAt && running.deliveredAt >= running.report.at)
      if (turnInterrupted || (marker !== undefined && !reportSettled)) {
        found.push({ ticketId: ticket.id, assignmentId: running.id })
      }
    }
    return found
  }

  /** Snapshot of the settle flag, persisted marker count, recovery streak, and crash-loop suspicion for health views. */
  summary(): { settled: boolean; markers: number; recoveries: number; crashLoopSuspected?: boolean } {
    const record = this.host.store.get(KV.runtime.recovery)
    return {
      settled: record?.settled ?? true,
      markers: this.markerKeys().length,
      recoveries: record?.recoveries ?? 0,
      crashLoopSuspected: this.crashLoop,
    }
  }

  /** Clear the settle timer and stop future marker writes from this guard instance. */
  stop(): void {
    this.stopped = true
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined }
  }
}
