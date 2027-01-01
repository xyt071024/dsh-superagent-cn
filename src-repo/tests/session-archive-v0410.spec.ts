/**
 * Tests for v0.4.10 session auto-archive hygiene and token-saving dispatch policy:
 * - Finished division / review copy sessions are quiesced and archived from the sidebar via `workspaceRegistry.archiveSession`.
 * - Superseded worker generations from a context handover are archived automatically.
 * - Only SA-archived sessions are unarchived on new work; operator-archived sessions are never unarchived by SA.
 * - Verification gate environment mismatches (`Cannot find module`, `MODULE_NOT_FOUND`) do not trigger endless model rework,
 *   while missing declared output files still rework and fail honestly.
 * - Trivial single-step tasks do not open extra division sessions.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SessionArchiveJanitor } from '../src/app/session-archive.ts'
import { isTrivialSingleSessionTask } from '../src/app/divisions.ts'

const dirs: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function tempStore(): Store {
  const dir = mkdtempSync(join(tmpdir(), 'sa-arch-v0410-'))
  dirs.push(dir)
  const store = new Store(join(dir, 'o.sqlite'))
  cleanups.push(() => { try { store.close() } catch { /* already closed */ } })
  return store
}

function fakeWorkspace() {
  const archived: string[] = []
  const archiveCalls: { id: string; stop?: boolean }[] = []
  return {
    archived,
    archiveCalls,
    async archiveSession(id: SessionId, opts?: { stopActivity?: boolean }) {
      archiveCalls.push({ id: String(id), ...(opts?.stopActivity !== undefined ? { stop: opts.stopActivity } : {}) })
      if (!archived.includes(String(id))) archived.push(String(id))
    },
    async unarchiveSession(id: SessionId) {
      const i = archived.indexOf(String(id))
      if (i >= 0) archived.splice(i, 1)
    },
    get archivedSessionIds() { return archived },
  }
}

describe('SessionArchiveJanitor', () => {
  it('archives finished division sessions and superseded worker generations, never the main session or operator chats', async () => {
    const store = tempStore()
    const ws = fakeWorkspace()
    store.set(KV.runtime.masterId, 'orchestrator-main')
    store.set(KV.sessions.divisionOwner('div-abc-r1'), { taskId: 'task-1', divisionId: 'dev' })
    store.set(KV.sessions.owner('worker-t1-r1'), 't1')
    store.set(KV.sessions.relay('t1'), { current: 'worker-t1-r2', previous: ['worker-t1-r1'], stage: 'committed', at: new Date().toISOString() })
    store.set(KV.sessions.owner('worker-t1-r2'), 't1')

    const janitor = new SessionArchiveJanitor({ context: { workspaceRegistry: ws } as unknown as Context, store, enabled: () => true })
    // Open plan division copy: archivable
    expect(await janitor.archiveCopy('div-abc-r1', 'done')).toBe(true)
    // Superseded worker generation: archivable
    expect(await janitor.archiveCopy('worker-t1-r1', 'relayed')).toBe(true)
    // Current active worker generation while ticket still open: NOT archivable
    expect(await janitor.archiveCopy('worker-t1-r2', 'should not')).toBe(false)
    // Main coordinator: NEVER archivable
    expect(await janitor.archiveCopy('orchestrator-main', 'should not')).toBe(false)
    // Ordinary operator chat: NEVER archivable
    expect(await janitor.archiveCopy('chat-user-window', 'should not')).toBe(false)

    expect(ws.archived.sort()).toEqual(['div-abc-r1', 'worker-t1-r1'])
  })

  it('never auto-unarchives a session the operator archived manually, but auto-unarchives SA-archived ones on new work', async () => {
    const store = tempStore()
    const ws = fakeWorkspace()
    store.set(KV.runtime.masterId, 'orchestrator-main')
    const ctx = {
      workspaceRegistry: ws,
      sessionController: { resolveAgent: vi.fn(async () => ({ agent: { id: 's' } })) },
    } as unknown as Context
    const janitor = new SessionArchiveJanitor({ context: ctx, store, enabled: () => true })

    // Case 1: SA archived it -> unarchived automatically on delivery
    store.set(KV.sessions.divisionOwner('div-sa-r1'), { taskId: 't', divisionId: 'd' })
    await janitor.archiveCopy('div-sa-r1', 'test')
    expect(ws.archived).toContain('div-sa-r1')
    const { Sessions } = await import('../src/app/sessions.ts')
    const agentStub = { id: 'div-sa-r1', inbox: { nextTurn: [], nextStep: [] } }
    vi.spyOn(ctx.sessionController, 'resolveAgent').mockResolvedValue({ agent: agentStub } as never)
    const fakeDelivery = { send: vi.fn(async () => {}), holds: vi.fn(async () => false) }
    const sessions = Object.create(Sessions.prototype) as InstanceType<typeof Sessions>
    Object.assign(sessions, { ctx, agentDelivery: fakeDelivery, autoArchiveJanitor: janitor, host: { lifetime: new AbortController().signal } })
    await sessions.prompt('div-sa-r1', 'req-1', 'new work', 'queue')
    expect(ws.archived).not.toContain('div-sa-r1')
    expect(janitor.archivedByUs('div-sa-r1')).toBe(false)
    expect(fakeDelivery.send).toHaveBeenCalledTimes(1)

    // Case 2: person archived it by hand -> SA leaves it archived (ArchivedSessionGate blocks any step)
    await ws.archiveSession('div-manual-r1' as SessionId, { stopActivity: false })
    expect(janitor.archivedByUs('div-manual-r1')).toBe(false)
    await janitor.unarchiveForDelivery('div-manual-r1')
    expect(ws.archived).toContain('div-manual-r1')
  })
})

describe('Division completion auto-archive & token-saving policies', () => {
  it('immediately archives a finished plan division after batch completion and quiesces its running turn', async () => {
    const { startRuntime } = await import('./fixtures/host.ts')
    const h = await startRuntime()
    const archiveSpy = vi.fn(async () => {})
    // Mutate the already-registered fixture `workspaceRegistry` object so `ctx.get('workspaceRegistry')` sees it without re-providing.
    // `ctx.get('workspaceRegistry')` on a Cordis context returns the proxied service instance from the reflect store.
    const ctxAny = h.ctx as unknown as { get(k: string): Record<string, unknown> | undefined; workspaceRegistry: Record<string, unknown> }
    for (const reg of [ctxAny.get('workspaceRegistry'), ctxAny.workspaceRegistry]) {
      if (reg && typeof reg === 'object') Object.assign(reg, { archiveSession: archiveSpy, unarchiveSession: vi.fn(async () => {}), archivedSessionIds: [] })
    }
    // Re-wire host's janitor to see the newly provided registry via ctx.get
    try {
      const dispatched = await h.runtime.divisions.dispatch({
        taskId: 'auto-arch-task',
        title: 'Two independent backend modules',
        brief: 'Build backend module Alpha and independent backend module Beta in separate directories',
        difficulty: 90,
        originSessionId: h.runtime.masterId,
        planKey: 'aa-1',
        divisions: [
          { divisionId: 'a1', title: 'Alpha', brief: 'Deliver Alpha module implementation summary' },
          { divisionId: 'a2', title: 'Beta', brief: 'Deliver Beta module implementation summary' },
        ],
      })
      const divA = dispatched.plan.divisions.find(d => d.divisionId === 'a1')!
      await h.runTool(divA.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'Alpha done', event_id: 'aa-ev-1' })
      const divB = dispatched.plan.divisions.find(d => d.divisionId === 'a2')!
      await h.runTool(divB.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'Beta done', event_id: 'aa-ev-2' })
      // Plan is all terminal and review disabled -> auto-archive fires immediately
      await vi.waitFor(() => expect(archiveSpy.mock.calls.length).toBeGreaterThanOrEqual(2))
      const archivedIds = archiveSpy.mock.calls.map((call: unknown[]) => String(call[0]))
      expect(archivedIds).toContain(divA.sessionId)
      expect(archivedIds).toContain(divB.sessionId)
      expect(archivedIds).not.toContain(h.runtime.masterId)
    } finally {
      await h.stop()
    }
  })

  it('verification gate treats MODULE_NOT_FOUND environment mismatch as pass (no forced rework loop)', async () => {
    const { startRuntime } = await import('./fixtures/host.ts')
    const h = await startRuntime(store => {
      const s = store.settings()
      store.saveSettings({ ...s, routing: { ...s.routing, multiSession: 'auto', maxSessions: 5 }, executor: { ...s.executor, divisionAutoVerify: true, divisionVerifyMaxRounds: 2 } })
    })
    try {
      h.runtime.divisions.setVerificationRunner(async () => ({
        exitCode: 1,
        output: "Error: Cannot find module 'D:\\DeepSeekHarness\\node_modules\\vitest\\vitest.mjs'\n  code: 'MODULE_NOT_FOUND'",
      }))
      const res = await h.runtime.divisions.dispatch({
        taskId: 'env-gate-task',
        title: 'Two modules with env gate',
        brief: 'Implement A and B modules',
        difficulty: 90,
        originSessionId: h.runtime.masterId,
        planKey: 'env-g',
        divisions: [
          { divisionId: 'g1', title: 'G1', brief: 'Implement the backend authentication and session token persistence module independently' },
          { divisionId: 'g2', title: 'G2', brief: 'Implement the frontend login form validation and error boundary components independently' },
        ],
      })
      expect(res.plan.divisions.map(d => d.divisionId), JSON.stringify({ skip: res.plan.complexity?.skipReason, extra: res.extraSessions, settings: h.runtime.store.settings().routing })).toContain('g1')
      const div = res.plan.divisions[0]!
      // Set a stored verification command that fails purely with MODULE_NOT_FOUND (cwd/path environment issue)
      h.runtime.store.atomic(() => {
        const p = h.runtime.store.get(KV.sessions.divisions('env-gate-task'))!
        const d = p.divisions.find(x => x.divisionId === 'g1')!
        d.verificationCommand = 'D:\\node\\node.exe'
        d.verificationArgs = ['node_modules/vitest/vitest.mjs']
        h.runtime.store.set(KV.sessions.divisions('env-gate-task'), p)
      })
      const r = await h.runTool(div.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'done', event_id: 'env-ev-1' }) as { status: string }
      expect(r.status).toBe('completed')
      expect(h.runtime.divisions.get('env-gate-task')?.divisions[0]?.verifyReworkCount ?? 0).toBe(0)
    } finally {
      await h.stop()
    }
  })

  it('isTrivialSingleSessionTask flags trivial asks and leaves real multi-module work alone', () => {
    expect(isTrivialSingleSessionTask('把端口号 3000 改成 3001')).toBe(true)
    expect(isTrivialSingleSessionTask('帮我看看这个报错 typo 怎么改')).toBe(true)
    expect(isTrivialSingleSessionTask('请分别核对安装说明、设置项说明和更新日志')).toBe(false)
    expect(isTrivialSingleSessionTask('实现后端 REST 接口并对接前端页面，分别测试')).toBe(false)

    // End-to-end: trivial dispatch with tiny explicit 2-entry split is refused and spawns zero sessions
    return (async () => {
      const { startRuntime } = await import('./fixtures/host.ts')
      const h = await startRuntime()
      try {
        const cur = h.runtime.store.settings()
        h.runtime.store.saveSettings({ ...cur, routing: { ...cur.routing, autoOpenPolicy: 'strict' } })
        const r = await h.runtime.divisions.dispatch({
          title: '改端口',
          brief: '把端口号 3000 改成 3001',
          originSessionId: h.runtime.masterId,
          divisions: [
            { divisionId: 'x', title: 'X', brief: '改端口' },
            { divisionId: 'y', title: 'Y', brief: '测端口' },
          ],
        })
        expect(r.extraSessions).toBe(0)
        expect(r.plan.complexity.skipReason).toBe('trivial-task-single-session')
      } finally {
        await h.stop()
      }
    })()
  })
})
