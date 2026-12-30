/**
 * v0.4.7 regression tests for full-session audit findings:
 * - ordinary top-level chats (default `standard` preset) get division tools and guidance so clicking "+ new chat" can split work
 * - chat context handover injects snapshot without auto-waking a queue turn (no unsolicited rerun)
 * - code-level verification rework never records rejected eventIds into deliveredEventIds (re-report with same/new id works)
 * - terminal division reports coalesce into ONE `[division_batch_done]` wake-up; progress reports are passive
 * - per-division `model` override is honoured and validated via orchestrator_dispatch and task_send
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SessionRelay } from '../src/app/relay.ts'
import { DivisionCoordinator } from '../src/app/divisions.ts'
import { KV } from '../src/kv.ts'

function makeStore() {
  const dir = mkdtempSync(join(tmpdir(), 'sa-v047-'))
  const store = new Store(join(dir, 'o.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    ...store.settings(),
    executor: { ...store.settings().executor, reviewEnabled: false, divisionAutoVerify: true, divisionVerifyMaxRounds: 2 },
    routing: { ...store.settings().routing, multiSession: 'auto' },
  }))
  return { dir, store, cleanup: () => { try { store.close() } catch {} ; rmSync(dir, { recursive: true, force: true }) } }
}

describe('v0.4.7 top-level chat, collaboration batching and verification rework fixes', () => {
  it('handover snapshot reaches target chat via inject WITHOUT waking an extra queue turn', async () => {
    const { store, cleanup } = makeStore()
    const prompts: Array<{ id: string; req: string; mode: unknown; text: string }> = []
    const heldIds = new Set<string>()
    const fakeAgent = {
      id: 'chat-orig',
      status: 'idle',
      cancel: () => {},
      inbox: { nextTurn: [], nextStep: [] },
      session: {
        id: 'chat-orig',
        header: { agentPreset: 'standard', cwd: '/tmp/work' },
        snapshotEvents: () => [
          { type: 'user/message', data: { content: [{ type: 'text', text: '请帮我排查构建失败' }] } },
          { type: 'assistant/message', data: { content: [{ type: 'text', text: '正在检查构建日志' }] } },
        ],
        requestHeader: () => ({ config: { provider: 'p1', model: 'm1' } }),
      },
    }
    const promptFn = async (id: string, req: string, text: string, mode: unknown) => { prompts.push({ id, req, mode, text }); heldIds.add(req) }
    const host = {
      context: {
        agents: new Map([['chat-orig', fakeAgent]]),
        sessionController: { inspect: async () => ({ events: fakeAgent.session.snapshotEvents() }) },
        workspaceRegistry: { list: () => [{ id: 'ws1', path: '/tmp/work', sessionIds: ['chat-orig'] }] },
      } as unknown as Context,
      store,
      sessions: {
        isChatCoordinator: () => false,
        sessionModel: () => ({ provider: 'p1', model: 'm1' }),
        ensureChatRelay: async () => fakeAgent,
        holds: async (_id: string, req: string) => heldIds.has(req),
        prompt: promptFn,
      } as never,
      relay: { route: (s: string) => s },
      report: () => {},
    } as never
    try {
      const relay = new SessionRelay(host)
      const result = await relay.moveChatSession('chat-orig', 0.65)
      if (!('moved' in result)) throw new Error('move refused: ' + (result as { refused: string }).refused)
      expect('moved' in result).toBe(true)
      // Only the snapshot itself is sent, via { inject }, and NO 'queue'/'steer' activation prompt is pushed!
      expect(prompts.length).toBe(1)
      expect(typeof prompts[0]!.mode).toBe('object')
      expect(prompts[0]!.text).toContain('请帮我排查构建失败')
    } finally {
      cleanup()
    }
  })

  it('verification rework does not consume event_id so re-reporting with the same event_id after fix succeeds', async () => {
    const { store, cleanup } = makeStore()
    let verifyShouldPass = false
    let filesCreated = false
    const originPrompts: Array<{ mode: unknown; text: string }> = []
    const divPrompts: Array<{ mode: unknown; text: string }> = []

    const host = {
      context: { agents: new Map(), sessionController: { resolveAgent: async () => ({ error: {} }) } } as unknown as Context,
      store,
      masterId: 'master-1',
      coordinatorCwd: '/tmp',
      report: () => {},
      relay: { route: (s: string) => s },
      verificationRunner: async () => ({ exitCode: verifyShouldPass ? 0 : 1, output: verifyShouldPass ? 'OK' : 'assertion failed' }),
      outbox: { send: async () => {}, status: () => ({}) },
      commands: { runChecked: async () => ({ stdout: '', stderr: '' }) },
      sessions: {
        holds: async () => false,
        prompt: async (id: string, _req: string, text: string, mode: unknown) => {
          if (id.startsWith('div-')) divPrompts.push({ mode, text })
          else originPrompts.push({ mode, text })
        },
        ensureDivision: async () => ({}),
        sessionModel: () => ({ provider: 'p1', model: 'm1' }),
        validateModelInCatalog: async () => ({ valid: true }),
      },
    }
    try {
      const dc = new DivisionCoordinator(host as never)
      const dispatched = await dc.dispatch({
        title: 'Fix calc',
        brief: '修 calc 逻辑并跑测试',
        originSessionId: 'chat-user-1',
        difficulty: 80,
        divisions: [
          { divisionId: 'calc', title: 'Fix calc module', brief: '修 calc 模块代码' },
        ],
      })
      expect(dispatched.extraSessions).toBe(1)
      // Clear startup origin notifications if any and record baseline prompt count
      const baseOriginCount = originPrompts.length

      const dcInternal = dc as unknown as { checkExpectedFiles?: unknown }
      void dcInternal
      // Patch verification checkExpectedFiles import? Instead pass a verification command that uses our controlled runner and no files:
      const plan = store.get(KV.sessions.divisions(dispatched.plan.taskId))!
      plan.directory = ''
      plan.divisions[0]!.brief = '修 calc 模块代码'  // no explicit file path extraction
      plan.divisions[0]!.verificationCommand = 'npm test'
      plan.divisions[0]!.acceptanceFiles = []
      store.set(KV.sessions.divisions(plan.taskId), plan)
      void filesCreated

      // First completion report FAILS code-level verification
      const r1 = await dc.reportDivision({
        taskId: plan.taskId,
        divisionId: 'calc',
        state: 'completed',
        summary: '修好了',
        result: '第一次未跑过测试',
        eventId: 'evt-fixed-1',
      })
      expect(r1.status).toBe('running')
      const storedAfterFail = store.get(KV.sessions.divisions(plan.taskId))!.divisions[0]!
      expect(storedAfterFail.deliveredEventIds).not.toContain('evt-fixed-1')

      // Now fix verification and re-report with the EXACT SAME event_id: must NOT be swallowed as duplicate!
      verifyShouldPass = true
      const r2 = await dc.reportDivision({
        taskId: plan.taskId,
        divisionId: 'calc',
        state: 'completed',
        summary: '已修复并跑通测试',
        result: '测试全过，运行 npm test 退出码 0',
        eventId: 'evt-fixed-1',
      })
      expect(r2.deduplicated).toBe(false)
      expect(r2.status).toBe('completed')
      const storedAfterPass = store.get(KV.sessions.divisions(plan.taskId))!.divisions[0]!
      expect(storedAfterPass.deliveredEventIds).toContain('evt-fixed-1')
      expect(storedAfterPass.verificationCommand).toBe('npm test')

      // Origin receives ONE batch notification (not passive progress spam), containing result + real verification command
      const batchMsgs = originPrompts.slice(baseOriginCount).filter(p => typeof p.mode === 'string' && p.text.includes('[division_batch_done]'))
      expect(batchMsgs.length).toBe(1)
      expect(batchMsgs[0]!.text).toContain('测试全过')
      expect(batchMsgs[0]!.text).toContain('npm test')
    } finally {
      cleanup()
    }
  })

  it('multi-division terminal reports notify origin ONLY once in a consolidated batch after all divisions finish', async () => {
    const { store, cleanup } = makeStore()
    const originWakes: Array<{ mode: unknown; text: string }> = []
    const host = {
      context: { agents: new Map(), sessionController: { resolveAgent: async () => ({ error: {} }) } } as unknown as Context,
      store,
      masterId: 'master-1',
      coordinatorCwd: '/tmp',
      report: () => {},
      relay: { route: (s: string) => s },
      verificationRunner: async () => ({ exitCode: 0, output: 'ok' }),
      outbox: { send: async () => {}, status: () => ({}) },
      sessions: {
        holds: async () => false,
        prompt: async (id: string, _req: string, text: string, mode: unknown) => {
          if (!id.startsWith('div-')) originWakes.push({ mode, text })
        },
        ensureDivision: async () => ({}),
        sessionModel: () => ({ provider: 'p1', model: 'm1' }),
        validateModelInCatalog: async () => ({ valid: true }),
      },
    }
    try {
      const dc = new DivisionCoordinator(host as never)
      const { plan } = await dc.dispatch({
        title: 'Two independent tasks',
        brief: '两件互不相干的事',
        originSessionId: 'chat-user-2',
        difficulty: 80,
        divisions: [
          { divisionId: 'part-a', title: 'Part A', brief: '做 A 部分', model: { provider: 'p2', model: 'custom-model-x' } },
          { divisionId: 'part-b', title: 'Part B', brief: '做 B 部分' },
        ],
      })
      for (const d of plan.divisions) {
        const row = store.get(KV.sessions.divisions(plan.taskId))!.divisions.find(x => x.divisionId === d.divisionId)!
        row.acceptanceFiles = []
        row.verificationCommand = undefined
      }
      const p0 = store.get(KV.sessions.divisions(plan.taskId))!
      expect(p0.divisions[0]!.model?.model).toBe('custom-model-x')
      expect(p0.divisions[1]!.model?.model).not.toBe('custom-model-x')

      // Progress report from part-a must NOT wake origin with a queue/steer turn
      originWakes.length = 0
      await dc.reportDivision({ taskId: plan.taskId, divisionId: 'part-a', state: 'progress', summary: 'A 完成一半了', eventId: 'p-a-prog' })
      expect(originWakes.filter(x => typeof x.mode === 'string')).toHaveLength(0)

      // First terminal completion (part-a done, part-b still running) must NOT wake origin to summarize prematurely
      await dc.reportDivision({ taskId: plan.taskId, divisionId: 'part-a', state: 'completed', summary: 'A 完成', result: 'A 产物已就绪', eventId: 'p-a-done' })
      expect(originWakes.filter(x => typeof x.mode === 'string')).toHaveLength(0)

      // Last terminal completion (part-b done -> all done) wakes origin ONCE with batch containing BOTH A and B
      await dc.reportDivision({ taskId: plan.taskId, divisionId: 'part-b', state: 'completed', summary: 'B 完成', result: 'B 产物已就绪', eventId: 'p-b-done' })
      const wakes = originWakes.filter(x => typeof x.mode === 'string')
      expect(wakes).toHaveLength(1)
      expect(wakes[0]!.text).toContain('[division_batch_done]')
      expect(wakes[0]!.text).toContain('A 产物已就绪')
      expect(wakes[0]!.text).toContain('B 产物已就绪')
    } finally {
      cleanup()
    }
  })

  it('ordinary top-level standard preset chat receives division tools and task_split alias so new chats can split work', async () => {
    const { startRuntime } = await import('./fixtures/host.ts')
    const h = await startRuntime()
    try {
      // Simulate creating a brand-new chat in workspace sidebar using default preset
      const created = await (h.controller.create as (a: unknown) => Promise<unknown>)({ sessionId: 'plain-user-chat-1' })
      void created
      // Fixture controller.create signature is ({ sessionId }) -> creates agent with default preset; check its header preset:
      const agent = h.agents.get('plain-user-chat-1') as unknown as { session: { header: { agentPreset?: string } } } | undefined
      expect(agent).toBeTruthy()
      // Trigger runtime's session binding by emitting agent creation event or runtime decorate hook
      // Check how Runtime binds non-master sessions: ctx.emit('agent/status', { agent, status: 'idle' }) or sessionController create?
      const rtAny = h.runtime as unknown as { sessions: { decorate?: (a: unknown) => Promise<void>; ensurePlain?: unknown } }
      if (rtAny.sessions.decorate) await rtAny.sessions.decorate(agent)
      // Also runtime listens to ctx.on('agent/status') or 'agent/session' - let's check h.tools keys:
      const toolMap = h.tools.get('plain-user-chat-1')
      expect(toolMap).toBeTruthy()
      expect(toolMap!.has('task_split')).toBe(true)
      expect(toolMap!.has('orchestrator_dispatch')).toBe(true)
      expect(toolMap!.has('task_send')).toBe(true)
      expect(toolMap!.has('task_status')).toBe(true)
      expect(toolMap!.has('task_list')).toBe(true)
    } finally {
      await h.stop()
    }
  })

  it('sendToDivision switches a specific division model when model override is supplied', async () => {
    const { store, cleanup } = makeStore()
    const selects: unknown[] = []
    const fakeDivAgent = {
      id: 'div-m-1',
      model: { select: (s: unknown) => { selects.push(s) } },
      session: { header: { agentPreset: 'dsh-superagent-worker' }, snapshotEvents: () => [], requestHeader: () => null, append: () => {} },
      ctx: { on: () => () => {}, effect: (fn: any) => fn() },
    }
    const ctxObj = new Context()
    ctxObj.reflect.provide('llm', {
      resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] } }),
      resolveCallConfig: async (v: unknown) => v,
    })
    ;(ctxObj as unknown as { agents: Map<string, unknown> }).agents = new Map([['div-m-1', fakeDivAgent]])
    ctxObj.reflect.provide('sessionPersistence', { flush: async () => {} })

    const host = {
      context: ctxObj,
      store,
      masterId: 'master-1',
      coordinatorCwd: '/tmp',
      report: () => {},
      relay: { route: (s: string) => s },
      outbox: { send: async () => {}, status: () => ({}) },
      sessions: {
        holds: async () => false,
        prompt: async () => {},
        ensureDivision: async () => ({}),
        sessionModel: () => ({ provider: 'p1', model: 'm1' }),
        validateModelInCatalog: async () => ({ valid: true }),
      },
    }
    try {
      const dc = new DivisionCoordinator(host as never)
      const { plan } = await dc.dispatch({
        title: 'Switch model test',
        brief: '改代码',
        originSessionId: 'chat-x',
        difficulty: 80,
        divisions: [{ divisionId: 'd1', title: 'D1', brief: '写代码' }],
      })
      // Bind plan's sessionId in KV divisionOwner so session lookups work
      const divSessId = store.get(KV.sessions.divisions(plan.taskId))!.divisions[0]!.sessionId
      ;(ctxObj as unknown as { agents: Map<string, unknown> }).agents.set(divSessId, { ...fakeDivAgent, id: divSessId })
      await dc.sendToDivision({
        taskId: plan.taskId, divisionId: 'd1',
        message: '请换用这个模型继续修改',
        requestId: 'req-switch-1',
        model: { provider: 'p9', model: 'special-fast-model' },
      })
      expect(selects.length).toBeGreaterThan(0)
      expect((selects[0] as { model: string }).model).toBe('special-fast-model')
      const saved = store.get(KV.sessions.divisions(plan.taskId))!.divisions[0]!
      expect(saved.model?.model).toBe('special-fast-model')
    } finally {
      cleanup()
    }
  })
})

