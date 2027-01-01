/**
 * v0.4.10 分工队列排空死锁修复、定时认领/补位超时回退、长期未提交认领回收与 todos 防漏项提醒回归测试。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { KV, type DivisionRecord, type DivisionWorkItem, type TaskPlan } from '../src/kv.ts'
import type { DivisionCoordinator, DivisionsHost } from '../src/app/divisions.ts'

interface PromptCall {
  sessionId: string
  requestId: string
  text: string
  mode: unknown
}

const iso = (ms: number) => new Date(ms).toISOString()

function makeDivision(overrides: Partial<DivisionRecord> & Pick<DivisionRecord, 'divisionId'>): DivisionRecord {
  const ts = iso(Date.parse('2027-01-01T00:00:00.000Z'))
  return {
    title: overrides.divisionId,
    brief: `brief for ${overrides.divisionId}`,
    dependsOn: [],
    slot: 0,
    sessionId: `sess-${overrides.divisionId}`,
    previousSessions: [],
    generation: 1,
    model: null,
    modelCalls: [],
    status: 'running',
    deliveredEventIds: [],
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  }
}

function makeWorkItem(overrides: Partial<DivisionWorkItem> & Pick<DivisionWorkItem, 'itemId' | 'ownerDivisionId'>): DivisionWorkItem {
  const ts = iso(Date.parse('2027-01-01T00:00:00.000Z'))
  return {
    title: overrides.itemId,
    brief: `brief for ${overrides.itemId}`,
    dependsOn: [],
    status: 'open',
    contributors: [],
    claimRevision: 0,
    claimEventIds: [],
    submitEventIds: [],
    mergeEventIds: [],
    createdAt: ts,
    updatedAt: ts,
    ...overrides,
  }
}

async function setupCoordinator(taskId: string, divisions: DivisionRecord[], workItems?: DivisionWorkItem[]) {
  const dir = mkdtempSync(join(tmpdir(), 'sa-v0410-'))
  const store = new Store(join(dir, 'o.sqlite'))
  store.saveSettings({
    ...store.settings(),
    routing: { ...store.settings().routing, multiSession: 'auto', maxSessions: 5, globalMaxActive: 10 },
    executor: { ...store.settings().executor, divisionAutoVerify: false, reviewEnabled: false },
  })
  const held = new Set<string>()
  const prompts: PromptCall[] = []
  const host = {
    context: { agents: new Map() },
    store,
    masterId: 'm',
    coordinatorCwd: dir,
    relay: { route: (s: string) => s },
    sessions: {
      ensureDivision: async () => ({}),
      holds: async (_sessionId: string, requestId: string) => held.has(requestId),
      prompt: async (sessionId: string, requestId: string, text: string, mode: unknown) => {
        prompts.push({ sessionId, requestId, text, mode })
        held.add(requestId)
      },
      sessionModel: () => null,
      isChatCoordinator: () => false,
    },
    report: () => {},
  } as unknown as DivisionsHost
  const plan: TaskPlan = {
    taskId,
    title: taskId,
    originSessionId: 'origin-1',
    originModel: null,
    planKey: `pk-${taskId}`,
    directory: dir,
    complexity: { hard: true, score: 80, threshold: 60, source: 'explicit', reason: 'test', signals: [], extraSessionsAllowed: true },
    maxSessions: 5,
    slots: Object.fromEntries(divisions.map((d, i) => [d.divisionId, i])),
    divisions,
    ...(workItems ? { workItems } : {}),
    createdAt: iso(Date.parse('2027-01-01T00:00:00.000Z')),
    updatedAt: iso(Date.parse('2027-01-01T00:00:00.000Z')),
  }
  store.set(KV.sessions.divisions(taskId), plan)
  const { DivisionCoordinator } = await import('../src/app/divisions.ts')
  const dc: DivisionCoordinator = new DivisionCoordinator(host)
  return {
    dir,
    store,
    host,
    dc,
    prompts,
    held,
    cleanup: () => {
      dc.stopScheduler()
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('v0.4.10 division queue drain, timed maintenance and todo reminders', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('drainQueue really launches a queued division end-to-end (no launchDivision mock) and delivers first prompt once', async () => {
    const ctx = await setupCoordinator('task-drain-real', [
      makeDivision({ divisionId: 'up', status: 'completed', result: 'upstream deliverable payload' }),
      makeDivision({ divisionId: 'down', status: 'queued', dependsOn: ['up'], slot: 1, sessionId: 'sess-down' }),
    ])
    try {
      // 不 mock launchDivision 本体：真实经过 launchDivision -> launchDivisionInner -> sessions.ensureDivision/prompt。
      const started = await ctx.dc.drainQueue()
      expect(started).toBe(1)
      const plan = ctx.dc.get('task-drain-real')!
      const down = plan.divisions.find(d => d.divisionId === 'down')!
      expect(down.status).toBe('running')
      const startPrompts = ctx.prompts.filter(p => p.requestId === 'division-start:task-drain-real:down')
      expect(startPrompts).toHaveLength(1)
      expect(startPrompts[0]!.sessionId).toBe('sess-down')
      expect(startPrompts[0]!.mode).toBe('queue')
      expect(startPrompts[0]!.text).toContain('upstream deliverable payload')

      // 已启动且 holds 已记录后再次排空，不得重复投递首次 prompt。
      const again = await ctx.dc.drainQueue()
      expect(again).toBe(0)
      expect(ctx.prompts.filter(p => p.requestId === 'division-start:task-drain-real:down')).toHaveLength(1)
    } finally {
      ctx.cleanup()
    }
  })

  it('drainQueue recovers legacy stuck pending divisions that never launched and never duplicates in-flight ones', async () => {
    const ctx = await setupCoordinator('task-pending-recover', [
      makeDivision({ divisionId: 'stuck', status: 'pending', slot: 0, sessionId: 'sess-stuck' }),
    ])
    try {
      const started = await ctx.dc.drainQueue()
      expect(started).toBe(1)
      expect(ctx.dc.get('task-pending-recover')!.divisions[0]!.status).toBe('running')
      expect(ctx.prompts.filter(p => p.requestId === 'division-start:task-pending-recover:stuck')).toHaveLength(1)

      // 正在 launchDivisionInner 途中（持有 launching 锁）的 pending 不被 drainQueue 重复拉起。
      const launchInner = (ctx.dc as unknown as { launching: Set<string> }).launching
      launchInner.add('task-pending-recover:stuck')
      ctx.store.atomic(() => {
        const p = ctx.store.get(KV.sessions.divisions('task-pending-recover'))!
        p.divisions[0]!.status = 'pending'
        ctx.store.set(KV.sessions.divisions('task-pending-recover'), p)
      })
      const during = await ctx.dc.drainQueue()
      expect(during).toBe(0)
      launchInner.delete('task-pending-recover:stuck')
      expect(ctx.prompts.filter(p => p.requestId === 'division-start:task-pending-recover:stuck')).toHaveLength(1)
    } finally {
      ctx.cleanup()
    }
  })

  it('startScheduler timer automatically reclaims expired offers without repeated writes or duplicate notices', async () => {
    vi.useFakeTimers()
    const ctx = await setupCoordinator('task-sched-offer', [
      makeDivision({ divisionId: 'owner', status: 'running' }),
      makeDivision({ divisionId: 'helper', status: 'waiting_deps', dependsOn: ['owner'], slot: 1 }),
    ], [makeWorkItem({ itemId: 'wi-sched', ownerDivisionId: 'owner' })])
    try {
      await ctx.dc.offerClaimableWorkItems('task-sched-offer', { triggerBy: 'test', offerTimeoutMs: 10_000 })
      ctx.prompts.length = 0

      ctx.dc.startScheduler()
      await vi.advanceTimersByTimeAsync(30_000)

      const plan = ctx.dc.get('task-sched-offer')!
      const item = plan.workItems!.find(w => w.itemId === 'wi-sched')!
      expect(item.offerTimedOutAt).toBeTruthy()
      const timeoutAudits = (plan.handoffAudit ?? []).filter(a => a.kind === 'offer_timeout' && a.itemId === 'wi-sched')
      expect(timeoutAudits).toHaveLength(1)
      const timeoutPrompts = ctx.prompts.filter(p => p.text.includes('[work_item_offer_timeout]') && p.text.includes('wi-sched'))
      expect(timeoutPrompts.length).toBeGreaterThan(0)
      expect(timeoutPrompts.length).toBeLessThanOrEqual(2) // owner + origin，各一次

      // 再推进 60 秒：幂等保护生效，不重复通知也不新增 offer_timeout 审计。
      ctx.prompts.length = 0
      await vi.advanceTimersByTimeAsync(60_000)
      const after = ctx.dc.get('task-sched-offer')!
      expect(after.handoffAudit!.filter(a => a.kind === 'offer_timeout')).toHaveLength(1)
      expect(ctx.prompts.filter(p => p.text.includes('[work_item_offer_timeout]'))).toHaveLength(0)

      // 已结束（全部 completed）计划不会被定时维护反复写库。
      ctx.store.atomic(() => {
        const p = ctx.store.get(KV.sessions.divisions('task-sched-offer'))!
        p.divisions.forEach(d => { d.status = 'completed' })
        ctx.store.set(KV.sessions.divisions('task-sched-offer'), p)
      })
      const frozenUpdatedAt = ctx.dc.get('task-sched-offer')!.updatedAt
      await vi.advanceTimersByTimeAsync(60_000)
      expect(ctx.dc.get('task-sched-offer')!.updatedAt).toBe(frozenUpdatedAt)
    } finally {
      ctx.dc.stopScheduler()
      ctx.cleanup()
    }
  })

  it('reclaimStaleClaims warns once per stale window then resets timed-out claims and re-offers without touching non-claimed items', async () => {
    const base = Date.parse('2027-01-02T00:00:00.000Z')
    vi.useFakeTimers()
    vi.setSystemTime(base)
    const ctx = await setupCoordinator('task-stale-claim', [
      makeDivision({ divisionId: 'owner', status: 'running' }),
      makeDivision({ divisionId: 'claimer', status: 'running', slot: 1 }),
      makeDivision({ divisionId: 'idle-peer', status: 'completed', slot: 2 }),
    ], [
      makeWorkItem({ itemId: 'wi-claim', ownerDivisionId: 'owner' }),
      makeWorkItem({ itemId: 'wi-sub', ownerDivisionId: 'owner', status: 'submitted', assigneeDivisionId: 'claimer' }),
      makeWorkItem({ itemId: 'wi-merged', ownerDivisionId: 'owner', status: 'merged', assigneeDivisionId: 'claimer' }),
      makeWorkItem({ itemId: 'wi-mf', ownerDivisionId: 'owner', status: 'merge_failed', assigneeDivisionId: 'claimer' }),
    ])
    try {
      const claimed = await ctx.dc.claimWorkItem({
        taskId: 'task-stale-claim',
        itemId: 'wi-claim',
        claimantDivisionId: 'claimer',
        eventId: 'ev-claim-1',
      })
      expect(claimed.claimed).toBe(true)
      expect(claimed.item.claimedAt).toBe(iso(base))
      ctx.prompts.length = 0

      // 阶段 1：超过 staleMs（10s）未提交 -> 发提醒，不回退 open。
      const staleAt = base + 10_001
      const first = await ctx.dc.reclaimStaleClaims({ staleMs: 10_000, timeoutMs: 30_000, nowMs: staleAt })
      expect(first.staleItems).toContain('wi-claim')
      expect(first.reclaimedItems).toEqual([])
      let plan = ctx.dc.get('task-stale-claim')!
      let wi = plan.workItems!.find(w => w.itemId === 'wi-claim')!
      expect(wi.status).toBe('claimed')
      expect(wi.claimStaleNoticeAt).toBe(iso(staleAt))
      expect(plan.handoffAudit!.filter(a => a.kind === 'claim_stale')).toHaveLength(1)
      const stalePrompts = ctx.prompts.filter(p => p.text.includes('[work_item_claim_stale]'))
      expect(stalePrompts.some(p => p.sessionId === 'sess-claimer')).toBe(true)
      expect(stalePrompts.some(p => p.sessionId === 'sess-owner')).toBe(true)
      expect(stalePrompts.some(p => p.sessionId === 'sess-idle-peer')).toBe(false)

      // 窗口内重复检查幂等，不重复轰炸。
      ctx.prompts.length = 0
      await ctx.dc.reclaimStaleClaims({ staleMs: 10_000, timeoutMs: 30_000, nowMs: staleAt + 5_000 })
      expect(ctx.prompts.filter(p => p.text.includes('[work_item_claim_stale]'))).toHaveLength(0)
      expect(ctx.dc.get('task-stale-claim')!.handoffAudit!.filter(a => a.kind === 'claim_stale')).toHaveLength(1)

      // 阶段 2：超过 timeoutMs（30s）仍无提交 -> 重置 open、清字段、claimRevision+1、重新向空闲成员 offer。
      const timeoutAt = base + 30_001
      const second = await ctx.dc.reclaimStaleClaims({ staleMs: 10_000, timeoutMs: 30_000, nowMs: timeoutAt })
      expect(second.reclaimedItems).toEqual(['wi-claim'])
      plan = ctx.dc.get('task-stale-claim')!
      wi = plan.workItems!.find(w => w.itemId === 'wi-claim')!
      expect(wi.status).toBe('open')
      expect(wi.assigneeDivisionId).toBeUndefined()
      expect(wi.claimStaleNoticeAt).toBeUndefined()
      // 旧 offer 字段已清理；随后立刻触发的重新 offer 只写入新一轮 claimRevision 的新补位记录。
      expect(Date.parse(wi.offerExpiresAt!)).toBeGreaterThan(timeoutAt)
      expect(wi.offerTimedOutAt).toBeUndefined()
      expect(wi.offeredTo).toEqual(['idle-peer'])
      expect(wi.claimRevision).toBe(claimed.item.claimRevision + 1)
      const timeoutAudit = plan.handoffAudit!.find(a => a.kind === 'claim_timeout')!
      expect(timeoutAudit.detail).toContain('claimer')
      expect(ctx.prompts.some(p => p.text.includes('[work_item_available]') && p.text.includes('wi-claim'))).toBe(true)

      // 非 claimed 状态绝不回收。
      for (const id of ['wi-sub', 'wi-merged', 'wi-mf']) {
        const other = plan.workItems!.find(w => w.itemId === id)!
        expect(other.assigneeDivisionId).toBe('claimer')
      }
      expect(plan.handoffAudit!.filter(a => a.kind === 'claim_timeout')).toHaveLength(1)
    } finally {
      ctx.cleanup()
    }
  })

  it('updateDivisionTodos records todoUpdatedAt and checkTodoReminders sends passive reminders with reset and completion rules', async () => {
    const base = Date.now()
    const ctx = await setupCoordinator('task-todo-remind', [
      makeDivision({ divisionId: 'worker', status: 'running', sessionId: 'sess-worker' }),
      makeDivision({ divisionId: 'idle', status: 'completed', slot: 1 }),
    ])
    try {
      ctx.dc.updateDivisionTodos({
        taskId: 'task-todo-remind',
        divisionId: 'worker',
        merge: false,
        todos: [
          { id: 'step-1', content: '实现核心模块', status: 'in_progress' },
          { id: 'step-2', content: '补齐回归测试', status: 'pending' },
        ],
      })
      let worker = ctx.dc.get('task-todo-remind')!.divisions[0]!
      expect(worker.todoUpdatedAt).toBeTruthy()

      const updatedMs = Date.parse(worker.todoUpdatedAt!)
      // 未到期不提醒。
      expect(await ctx.dc.checkTodoReminders({ intervalMs: 60_000, nowMs: updatedMs + 30_000 })).toEqual([])
      // 到期提醒一次。
      const reminded = await ctx.dc.checkTodoReminders({ intervalMs: 60_000, nowMs: updatedMs + 60_001 })
      expect(reminded).toEqual(['worker'])
      worker = ctx.dc.get('task-todo-remind')!.divisions[0]!
      expect(worker.todoReminderLastAt).toBe(iso(updatedMs + 60_001))
      expect(ctx.dc.get('task-todo-remind')!.handoffAudit!.some(a => a.kind === 'todo_reminder')).toBe(true)
      const reminderPrompts = ctx.prompts.filter(p => p.text.includes('[todo_checklist_reminder]'))
      expect(reminderPrompts).toHaveLength(1)
      expect(reminderPrompts[0]!.text).toContain('step-1')
      expect(reminderPrompts[0]!.text).toContain('step-2')
      expect(reminderPrompts[0]!.text).toContain('orchestrator_division_todo')
      expect(reminderPrompts[0]!.text).toContain('不要凭记忆编造已完成项')
      expect(reminderPrompts[0]!.sessionId).toBe('sess-worker')
      // passive: true 走 inject 非唤醒模式，而不是 queue/steer 唤醒。
      expect(typeof reminderPrompts[0]!.mode).toBe('object')
      expect((reminderPrompts[0]!.mode as { inject?: string }).inject).toBeTruthy()

      // 同一间隔内重复检查不重复投递。
      expect(await ctx.dc.checkTodoReminders({ intervalMs: 60_000, nowMs: updatedMs + 70_000 })).toEqual([])
      expect(ctx.prompts.filter(p => p.text.includes('[todo_checklist_reminder]'))).toHaveLength(1)

      // context 工具返回 todoReminderDue：刚更新/刚提醒时为 false，超期未更新时为 true。
      const tools = ctx.dc.divisionTools({} as never, 'task-todo-remind', 'worker')
      const contextTool = tools.find(t => t.name === 'orchestrator_division_context')!
      const freshOut = await contextTool.execute({}, new AbortController().signal) as { todoReminderDue: boolean }
      expect(freshOut.todoReminderDue).toBe(false)
      ctx.store.atomic(() => {
        const p = ctx.store.get(KV.sessions.divisions('task-todo-remind'))!
        p.divisions[0]!.todoUpdatedAt = iso(Date.now() - 20 * 60_000)
        delete p.divisions[0]!.todoReminderLastAt
        ctx.store.set(KV.sessions.divisions('task-todo-remind'), p)
      })
      const dueOut = await contextTool.execute({}, new AbortController().signal) as { todoReminderDue: boolean }
      expect(dueOut.todoReminderDue).toBe(true)

      // todos 内容签名变化重置提醒节奏（清掉 todoReminderLastAt 并刷新 todoUpdatedAt）。
      ctx.prompts.length = 0
      ctx.dc.updateDivisionTodos({
        taskId: 'task-todo-remind',
        divisionId: 'worker',
        merge: true,
        todos: [{ id: 'step-1', content: '实现核心模块', status: 'completed' }],
      })
      worker = ctx.dc.get('task-todo-remind')!.divisions[0]!
      expect(worker.todoReminderLastAt).toBeUndefined()
      const afterUpdateMs = Date.parse(worker.todoUpdatedAt!)
      expect(await ctx.dc.checkTodoReminders({ intervalMs: 60_000, nowMs: afterUpdateMs + 60_001 })).toEqual(['worker'])
      expect(ctx.prompts.some(p => p.text.includes('step-2') && !p.text.includes('step-1 (in_progress)'))).toBe(true)

      // 全部 completed 后不提醒（即使非 running 分工带未完成 todo 也不提醒）。
      ctx.dc.updateDivisionTodos({
        taskId: 'task-todo-remind',
        divisionId: 'worker',
        merge: false,
        todos: [{ id: 'step-1', content: '实现核心模块', status: 'completed' }],
      })
      ctx.dc.updateDivisionTodos({
        taskId: 'task-todo-remind',
        divisionId: 'idle',
        merge: false,
        todos: [{ id: 'idle-1', content: '不该提醒的项', status: 'pending' }],
      })
      ctx.prompts.length = 0
      expect(await ctx.dc.checkTodoReminders({ intervalMs: 1_000, nowMs: Date.now() + 10 * 60_000 })).toEqual([])
      expect(ctx.prompts).toHaveLength(0)
      expect(ctx.held.size).toBeGreaterThan(0)
    } finally {
      ctx.cleanup()
    }
  })

  it('tickMaintenance isolates per-plan failures so one bad plan never kills maintenance for others or the scheduler timer', async () => {
    vi.useFakeTimers()
    const ctx = await setupCoordinator('task-maint-ok', [
      makeDivision({ divisionId: 'worker', status: 'running' }),
    ], [makeWorkItem({ itemId: 'wi-bad-plan-proof', ownerDivisionId: 'worker', offerExpiresAt: iso(Date.now() - 1000) })])
    try {
      // 植入一个会让 store.get 抛错的坏计划键，验证 tickMaintenance 不向外抛异常且正常计划仍被处理。
      ctx.store.set(KV.sessions.divisions('task-bad-plan'), { taskId: 'task-bad-plan' } as never)
      const origGet = ctx.store.get.bind(ctx.store)
      vi.spyOn(ctx.store, 'get').mockImplementation(((k: string) => {
        if (k === KV.sessions.divisions('task-bad-plan')) throw new Error('corrupted plan record')
        return origGet(k as never)
      }) as never)

      await expect(ctx.dc.tickMaintenance({ force: true })).resolves.toBeUndefined()
      const good = ctx.dc.get('task-maint-ok')!
      expect(good.workItems!.find(w => w.itemId === 'wi-bad-plan-proof')!.offerTimedOutAt).toBeTruthy()
    } finally {
      ctx.cleanup()
    }
  })

  it('offerClaimableWorkItems refreshes offerExpiresAt when a new peer appears after offer timeout so it is not immediately re-timed-out', async () => {
    vi.useFakeTimers()
    const base = Date.parse('2027-01-03T00:00:00.000Z')
    vi.setSystemTime(base)
    const ctx = await setupCoordinator('task-offer-refresh', [
      makeDivision({ divisionId: 'owner', status: 'running' }),
      makeDivision({ divisionId: 'peer-1', status: 'completed', slot: 1 }),
      makeDivision({ divisionId: 'peer-2', status: 'running', slot: 2 }),
    ], [makeWorkItem({ itemId: 'wi-offer-refresh', ownerDivisionId: 'owner' })])
    try {
      // 第一轮：只推给 peer-1，窗口 10s。
      await ctx.dc.offerClaimableWorkItems('task-offer-refresh', { offerTimeoutMs: 10_000 })
      let item = ctx.dc.get('task-offer-refresh')!.workItems![0]!
      expect(item.offeredTo).toEqual(['peer-1'])
      const firstExpires = Date.parse(item.offerExpiresAt!)
      expect(firstExpires).toBe(base + 10_000)

      // 超时回退：offerTimedOutAt 写入。
      const afterFirstTimeout = base + 10_001
      const timedOut1 = await ctx.dc.reclaimExpiredOffers('task-offer-refresh', afterFirstTimeout)
      expect(timedOut1.timedOutItems).toEqual(['wi-offer-refresh'])
      item = ctx.dc.get('task-offer-refresh')!.workItems![0]!
      expect(item.offerTimedOutAt).toBe(iso(afterFirstTimeout))

      // 没有新 peer 时再次触发 offer：不清理 offerTimedOutAt，也不重复通知。
      vi.setSystemTime(afterFirstTimeout)
      const noNew = await ctx.dc.offerClaimableWorkItems('task-offer-refresh', { offerTimeoutMs: 60_000 })
      expect(noNew.offered).toEqual([])
      expect(ctx.dc.get('task-offer-refresh')!.workItems![0]!.offerTimedOutAt).toBe(iso(afterFirstTimeout))

      // peer-2 变为空闲（completed）：新 peer 产生新 offer，offerExpiresAt 必须刷新为完整新窗口。
      vi.setSystemTime(base + 20_000)
      ctx.store.atomic(() => {
        const p = ctx.store.get(KV.sessions.divisions('task-offer-refresh'))!
        p.divisions.find(d => d.divisionId === 'peer-2')!.status = 'completed'
        ctx.store.set(KV.sessions.divisions('task-offer-refresh'), p)
      })
      const reoffer = await ctx.dc.offerClaimableWorkItems('task-offer-refresh', { offerTimeoutMs: 60_000 })
      expect(reoffer.offered).toEqual([{ itemId: 'wi-offer-refresh', peerDivisionId: 'peer-2' }])
      item = ctx.dc.get('task-offer-refresh')!.workItems![0]!
      expect(item.offeredTo).toEqual(['peer-1', 'peer-2'])
      expect(item.offerTimedOutAt).toBeUndefined()
      expect(Date.parse(item.offerExpiresAt!)).toBe(base + 20_000 + 60_000)

      // 新 peer 刚收到 offer 后的下一轮立即检查：绝不立刻超时，也不重复轰炸 owner。
      const nextTick = await ctx.dc.reclaimExpiredOffers('task-offer-refresh', base + 20_001)
      expect(nextTick.timedOutItems).toEqual([])
      expect(ctx.dc.get('task-offer-refresh')!.workItems![0]!.offerTimedOutAt).toBeUndefined()
    } finally {
      ctx.cleanup()
    }
  })

  it('drainQueue counts only genuinely started divisions and returns 0 when launchDivisionInner fails', async () => {
    const ctx = await setupCoordinator('task-drain-count', [
      makeDivision({ divisionId: 'ok-div', status: 'queued', slot: 0, sessionId: 'sess-ok-div' }),
      makeDivision({ divisionId: 'fail-div', status: 'queued', slot: 1, sessionId: 'sess-fail-div' }),
    ])
    try {
      const origEnsure = ctx.host.sessions.ensureDivision
      ctx.host.sessions.ensureDivision = (async (sessionId: string, ...rest: unknown[]) => {
        if (sessionId === 'sess-fail-div') throw new Error('simulated session create failure')
        return (origEnsure as (...args: unknown[]) => Promise<unknown>)(sessionId, ...rest)
      }) as typeof ctx.host.sessions.ensureDivision

      const started = await ctx.dc.drainQueue()
      expect(started).toBe(1)
      const plan = ctx.dc.get('task-drain-count')!
      expect(plan.divisions.find(d => d.divisionId === 'ok-div')!.status).toBe('running')
      expect(plan.divisions.find(d => d.divisionId === 'fail-div')!.status).toBe('failed')
    } finally {
      ctx.cleanup()
    }
  })
})
