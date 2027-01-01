/** Tests for SA's turn-interruption scanner, durable turn markers, and startup settle/crash-loop guard (v0.4.10). */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { TurnResumeGuard, wasTurnInterrupted } from '../src/app/auto-resume.ts'
import { Store } from '../src/app/store.ts'

const sessionWith = (events: { type: string; data?: unknown }[]) => ({ snapshotEvents: () => events })
const turnStart = (turn: number) => ({ type: 'turn/start', data: { turn } })
const turnEnd = (turn: number, reason: unknown) => ({ type: 'turn/end', data: { turn, reason } })

describe('wasTurnInterrupted', () => {
  it('treats a turn with start and no end as interrupted', () => {
    expect(wasTurnInterrupted(sessionWith([turnStart(1)]))).toMatchObject({ interrupted: true, turn: 1 })
  })
  it('treats completed (string or { kind }) and max-tokens as not interrupted', () => {
    expect(wasTurnInterrupted(sessionWith([turnStart(1), turnEnd(1, 'completed')]))).toMatchObject({ interrupted: false, turn: 1 })
    expect(wasTurnInterrupted(sessionWith([turnStart(1), turnEnd(1, { kind: 'completed' })])).interrupted).toBe(false)
    expect(wasTurnInterrupted(sessionWith([turnStart(2), turnEnd(2, { kind: 'max-tokens' })])).interrupted).toBe(false)
  })
  it('treats interrupted and cancelled reasons in string or object form as interrupted', () => {
    for (const reason of ['interrupted', 'cancelled', { kind: 'interrupted' }, { kind: 'cancelled' }]) {
      expect(wasTurnInterrupted(sessionWith([turnStart(3), turnEnd(3, reason)]))).toMatchObject({ interrupted: true, turn: 3 })
    }
  })
  it('returns false conservatively for empty logs or logs without turn events', () => {
    expect(wasTurnInterrupted(sessionWith([]))).toEqual({ interrupted: false, turn: 0 })
    expect(wasTurnInterrupted(sessionWith([{ type: 'user/message', data: {} }]))).toMatchObject({ interrupted: false, turn: 0 })
  })
  it('does not auto-resume a user-initiated stop unless explicitly requested, and uses the latest turn only', () => {
    const aborted = { kind: 'aborted', reason: { kind: 'user' } }
    const events = [turnStart(1), turnEnd(1, { kind: 'interrupted' }), turnStart(2), turnEnd(2, aborted)]
    expect(wasTurnInterrupted(sessionWith(events)).interrupted).toBe(false)
    expect(wasTurnInterrupted(sessionWith(events), { includeUserCancel: true }).interrupted).toBe(true)
    expect(wasTurnInterrupted(sessionWith([...events, turnStart(3)])).interrupted).toBe(true)
  })
  it('treats disposed cancellation as interrupted (matching official auto-resume disposal semantics)', () => {
    const reason = { kind: 'aborted', reason: { kind: 'disposed' } }
    expect(wasTurnInterrupted(sessionWith([turnStart(1), turnEnd(1, reason)])).interrupted).toBe(true)
  })
})

describe('TurnResumeGuard', () => {
  const dirs: string[] = []
  const stores: Store[] = []
  const guards: TurnResumeGuard[] = []
  const makeStore = () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-autoresume-'))
    dirs.push(dir)
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    stores.push(store)
    return { store, path: join(dir, 'orchestrator.sqlite') }
  }
  const makeGuard = (store: Store, extra: Record<string, unknown> = {}, now?: () => number) => {
    const guard = new TurnResumeGuard({ store, now, ...extra })
    guards.push(guard)
    return guard
  }

  afterEach(() => {
    vi.useRealTimers()
    for (const guard of guards.splice(0)) guard.stop()
    for (const store of stores.splice(0)) {
      try { store.close() } catch { /* already closed */ }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('defaults previousSettled to true and resumes cleanly on first startup', () => {
    const { store } = makeStore()
    const guard = makeGuard(store)
    expect(guard.assessAtStartup({ settleMs: 1000 })).toEqual({
      previousSettled: true, crashLoopSuspected: false, action: 'resume', deferMs: 0, markers: [],
    })
    expect(store.get(KV.runtime.recovery)).toMatchObject({ settled: false, recoveries: 0 })
  })

  it('defers with exponential backoff when the previous run died before settling, and resumes after settleMs elapsed', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
    const { store } = makeStore()
    const first = makeGuard(store)
    first.assessAtStartup({ settleMs: 1000 })
    // Simulate a crash 200ms into startup: stop() never ran markHostSettled, KV still holds settled:false.
    first.stop()
    vi.advanceTimersByTime(200)

    const second = makeGuard(store)
    const assessment = second.assessAtStartup({ settleMs: 1000 })
    expect(assessment.previousSettled).toBe(false)
    expect(assessment.crashLoopSuspected).toBe(true)
    expect(assessment.action).toBe('defer')
    expect(assessment.deferMs).toBe(15_000)
    expect(store.get(KV.runtime.recovery)).toMatchObject({ settled: false, recoveries: 1 })

    // Another immediate crash during the deferred startup increases recoveries and backoff.
    second.start({ settleMs: 1000 })
    second.stop()
    vi.advanceTimersByTime(300)
    const third = makeGuard(store)
    expect(third.assessAtStartup({ settleMs: 1000 }).deferMs).toBe(30_000)

    // A run that survives past settleMs flips settled back to true and resumes normally next time.
    third.start({ settleMs: 1000 })
    expect(store.get(KV.runtime.recovery)!.settled).toBe(false)
    vi.advanceTimersByTime(1100)
    expect(store.get(KV.runtime.recovery)!.settled).toBe(true)
    expect(third.summary().settled).toBe(true)
    third.stop()
    const fourth = makeGuard(store)
    expect(fourth.assessAtStartup({ settleMs: 1000 })).toMatchObject({ previousSettled: true, action: 'resume', deferMs: 0, crashLoopSuspected: false })
    expect(fourth.summary().recoveries).toBe(2)
    fourth.markHostSettled()
    expect(fourth.summary().settled).toBe(true)
  })

  it('persists turn markers across a real Store reopen and clears them on settled or user-stopped turn/end', () => {
    const { store, path } = makeStore()
    const guard = makeGuard(store)
    guard.observe('worker-t1', turnStart(1), { kind: 'worker', ticketId: 't1' })
    expect(store.get(KV.sessions.turnMarker('worker-t1'))).toMatchObject({ sessionId: 'worker-t1', turn: 1, kind: 'worker', ticketId: 't1' })

    // Simulate a hard crash: close SQLite without clearing in-memory state and open a fresh Store on the same file.
    store.close()
    const reopened = new Store(path)
    stores.push(reopened)
    const guard2 = makeGuard(reopened)
    expect(guard2.assessAtStartup({ settleMs: 60_000 }).markers).toContain('worker-t1')

    guard2.observe('worker-t1', turnEnd(1, { kind: 'interrupted' }))
    expect(reopened.get(KV.sessions.turnMarker('worker-t1'))).toBeDefined()
    expect(guard2.summary().markers).toBe(1)

    // User-initiated cancel is a deliberate stop, so its marker clears.
    guard2.observe('chat-1', turnStart(1))
    guard2.observe('chat-1', turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } }))
    expect(reopened.get(KV.sessions.turnMarker('chat-1'))).toBeUndefined()

    guard2.observe('worker-t1', turnEnd(1, { kind: 'completed' }))
    expect(reopened.get(KV.sessions.turnMarker('worker-t1'))).toBeUndefined()
    expect(reopened.keys('turn-marker:')).toHaveLength(0)
    expect(guard2.summary().markers).toBe(0)
  })

  it('lists interrupted running ticket assignments from persisted markers without listing settled reports', () => {
    const { store } = makeStore()
    const base = {
      origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] }, mandate: { strength: 'explicit', basis: { kind: 'explicit' } },
      title: 'T', threads: [], inputs: [], undelivered: [], createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    }
    store.tickets.save({ ...base, id: 't-open', assignments: [{ id: 'a1', state: 'running', createdAt: '2026-01-01T00:00:00Z' }] } as never)
    store.tickets.save({
      ...base, id: 't-settled',
      assignments: [{ id: 'a2', state: 'running', createdAt: '2026-01-01T00:00:00Z', report: { state: 'blocked', summary: 'q', at: '2026-01-01T00:01:00Z' } }],
    } as never)
    const guard = makeGuard(store)
    guard.observe('worker-t-open', turnStart(2), { kind: 'worker', ticketId: 't-open' })
    guard.observe('worker-t-settled', turnStart(1), { kind: 'worker', ticketId: 't-settled' })
    guard.observe('worker-t-settled', turnEnd(1, { kind: 'aborted', reason: { kind: 'user' } }))
    expect(guard.interruptedTicketAssignments()).toEqual([{ ticketId: 't-open', assignmentId: 'a1' }])
  })
})

describe('Runtime integration with TurnResumeGuard', () => {
  it('marks recovery settled on graceful Runtime shutdown, and exposes recovery summary in state', async () => {
    const { startRuntime } = await import('./fixtures/host.ts')
    const { mkdtempSync: mkd, rmSync: rm } = await import('node:fs')
    const host = await startRuntime()
    const sqlitePath = String((host.runtime.store.db.prepare('PRAGMA database_list').get() as { file: string }).file)
    await host.runtime.ready
    expect(host.runtime.recovery).toBeDefined()
    expect(host.runtime.recovery.summary().crashLoopSuspected).toBe(false)
    expect(host.runtime.store.get(KV.runtime.recovery)?.settled).toBe(false)
    // Spy on markHostSettled to prove graceful shutdown invokes it (marking settled:true before closing SQLite).
    const markSpy = vi.spyOn(host.runtime.recovery, 'markHostSettled')
    await host.stop()
    expect(markSpy).toHaveBeenCalledTimes(1)
    // And prove a persisted settled:true record yields no startup backoff (whereas settled:false would defer).
    const snapDir = mkd(join(tmpdir(), 'sa-v0410-shutdown-check-'))
    try {
      const { Store } = await import('../src/app/store.ts')
      const s = new Store(join(snapDir, 'o.sqlite'))
      try {
        s.set(KV.runtime.recovery, { settled: true, epoch: 1, startedAt: new Date(Date.now() - 1000).toISOString(), recoveries: 0 })
        const g = new TurnResumeGuard({ store: s })
        const plan = g.assessAtStartup({ settleMs: 60_000 })
        expect(plan.previousSettled).toBe(true)
        expect(plan.action).toBe('resume')
        expect(plan.deferMs).toBe(0)
      } finally { s.close() }
    } finally { rm(snapDir, { recursive: true, force: true }) }
  })
})
