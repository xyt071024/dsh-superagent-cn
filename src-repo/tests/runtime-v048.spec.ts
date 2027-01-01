import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Config, defaultStateDir, machineOf } from '../src/deployment.ts'
import { RoutingConfigSchema, SettingsSchema } from '../src/policy.ts'
import { QqConfigSchema, oneBotKind, pollBackoffMs, ONE_BOT_KINDS } from '../src/sources/qq.ts'
import { MailConfigSchema } from '../src/sources/mail.ts'
import { extractExpectedFiles, extractVerificationCommand, splitCommandLine } from '../src/app/verification.ts'
import { Store } from '../src/app/store.ts'
import type { Context } from '@deepseek-ai/cordis'

describe('v0.4.8 out-of-the-box and source hygiene fixes', () => {
  it('Config activates without an explicit stateDir and defaults isolateEnvironment to true', () => {
    const parsed = Config({})
    expect(typeof parsed.stateDir).toBe('string')
    expect(parsed.stateDir).toBe(defaultStateDir())
    expect(parsed.stateDir.length).toBeGreaterThan(3)
    const m = machineOf(parsed)
    expect(m.isolateEnvironment.get()).toBe(true)
  })

  it('defaults multiSession to auto while keeping explicit single respected', () => {
    expect(RoutingConfigSchema.parse({}).multiSession).toBe('auto')
    expect(RoutingConfigSchema.parse({ multiSession: 'single' }).multiSession).toBe('single')
  })

  it('enables QQ by default but leaves WeChat and WeCom disabled until configured', () => {
    const kinds = ONE_BOT_KINDS.map(s => oneBotKind(s.kind, s.title, s.description, s.variable))
    const qq = kinds.find(k => k.kind === 'qq')!
    const wx = kinds.find(k => k.kind === 'wechat')!
    const wc = kinds.find(k => k.kind === 'wecom')!
    expect(qq.defaultEnabled).toBeUndefined() // default true
    expect(wx.defaultEnabled).toBe(false)
    expect(wc.defaultEnabled).toBe(false)
  })

  it('allows empty mail address through MailConfigSchema while runtime health reports paused', () => {
    expect(MailConfigSchema.parse({}).address).toBe('')
    expect(MailConfigSchema.parse({ enabled: false, config: {} }).address).toBe('')
    expect(() => MailConfigSchema.parse({ address: 'not-an-email' })).toThrow()
  })

  it('computes exponential poll backoff capped at 60 seconds', () => {
    expect(pollBackoffMs(1, 5)).toBe(5_000)
    expect(pollBackoffMs(2, 5)).toBe(10_000)
    expect(pollBackoffMs(3, 5)).toBe(20_000)
    expect(pollBackoffMs(4, 5)).toBe(40_000)
    expect(pollBackoffMs(5, 5)).toBe(60_000)
    expect(pollBackoffMs(50, 5)).toBe(60_000)
    expect(pollBackoffMs(0, 5)).toBe(5_000)
  })

  it('extractExpectedFiles ignores do-not-modify mentions and extractVerificationCommand handles plain English run commands', () => {
    expect(extractExpectedFiles('不要修改 test.js，只解释它的作用')).toEqual([])
    expect(extractExpectedFiles('do not modify test.js, only explain')).toEqual([])
    expect(extractExpectedFiles('生成 reports/out.md 并修改 src/app.ts')).toEqual(expect.arrayContaining(['reports/out.md', 'src/app.ts']))
    expect(extractVerificationCommand('Run pnpm test to verify')).toEqual({ command: 'pnpm', args: ['test'] })
    expect(extractVerificationCommand('请运行 npm test')).toEqual({ command: 'npm', args: ['test'] })
    expect(splitCommandLine('node -e "process.exit(0)"')).toEqual(['node', '-e', 'process.exit(0)'])
  })

  it('verification gate refuses model override of brief-declared command and tolerates negative file mentions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-v048-gate-'))
    writeFileSync(join(dir, 'check.js'), 'process.exit(1)\n')
    const taskId = 'task-v048-gate'
    const divId = 'd1'
    let calls = 0
    const plan: any = {
      taskId, title: 'g', originSessionId: 'o1', planKey: 'pk', directory: dir, complexity: {}, maxSessions: 5, slots: { d1: 0 },
      divisions: [{ divisionId: divId, title: 'd1', brief: '修复 src/login.ts 的 bug。不要修改 test.js。验证命令: node check.js', dependsOn: [], slot: 0, sessionId: 'sess-d1', previousSessions: [], generation: 1, revision: 1, status: 'running', deliveredEventIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    const store: any = {
      get: () => plan,
      set: () => {},
      atomic: (fn: () => void) => fn(),
      settings: () => ({ executor: {}, routing: { maxSessions: 5 } }),
      tickets: { get: () => undefined },
    }
    const host: any = {
      store, context: {}, masterId: 'm', relay: { route: (s: string) => s },
      sessions: { prompt: async () => {}, ensureDivision: async () => ({}) },
      verificationRunner: async () => { calls += 1; return { exitCode: 1, output: 'real check failed' } },
    }
    try {
      const { DivisionCoordinator } = await import('../src/app/divisions.ts')
      const dc = new DivisionCoordinator(host)
      const res = await dc.reportDivision({
        taskId, divisionId: divId, state: 'completed', summary: 'claimed pass', eventId: 'ev-1',
        verificationCommand: 'node', verificationArgs: ['-e', 'process.exit(0)'],
      } as never) as { status: string }
      expect(calls).toBe(1) // brief's `node check.js` ran, not model's `process.exit(0)`
      expect(res.status).toBe('running') // sent back for rework
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Store migration disables factory-default wechat/wecom but keeps custom endpoint and user-saved single mode', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-v048-store-'))
    const dbPath = join(dir, 'o.sqlite')
    const rawDefaults = SettingsSchema.parse({ sources: { wechat: { enabled: true }, wecom: { enabled: true } } })
    expect(rawDefaults.sources.wechat!.enabled).toBe(true)
    rawDefaults.sources.wechat!.config.endpoint = 'http://127.0.0.1:3000'
    const custom = JSON.parse(JSON.stringify(rawDefaults))
    custom.sources.wecom.config.endpoint = 'http://127.0.0.1:3999'
    let s = new Store(dbPath)
    s.saveSettings({ ...rawDefaults, routing: { ...rawDefaults.routing, multiSession: 'single' } }, { source: 'panel', block: 'source:wechat' } as never)
    s.close()
    // Rewrite store with two wechat/wecom entries: one default, one custom
    s = new Store(dbPath)
    s.saveSettings({ ...rawDefaults, sources: custom.sources }, { source: 'panel', block: 'source:wecom' } as never)
    // Strip migration marker to force re-run check on next open
    ;(s as any).db.prepare("DELETE FROM kv WHERE key = 'migration:wechat-wecom-factory-off-v048'").run()
    const rev = (s as any).get('settings-revision') as number
    const saved = (s as any).get(`settings-version:${rev}`)
    saved.settings.routing = { ...saved.settings.routing, multiSession: 'single' }
    ;(s as any).set(`settings-version:${rev}`, saved)
    s.close()

    s = new Store(dbPath)
    try {
      const cur = s.settings()
      expect(cur.sources.wechat!.enabled).toBe(false)
      expect(cur.sources.wecom!.enabled).toBe(true) // custom port preserved
      expect(cur.routing.multiSession).toBe('single') // explicit user setting preserved
    } finally {
      s.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('extractVerificationCommand keeps positional arguments and splitCommandLine keeps explicit empty args', () => {
    expect(extractVerificationCommand('Run pnpm exec vitest run tests/a.spec.ts')).toEqual({
      command: 'pnpm', args: ['exec', 'vitest', 'run', 'tests/a.spec.ts'],
    })
    expect(extractVerificationCommand('运行 npm run test:unit tests/a.spec.ts')).toEqual({
      command: 'npm', args: ['run', 'test:unit', 'tests/a.spec.ts'],
    })
    expect(extractVerificationCommand('Run pnpm exec vitest run tests/a.spec.ts to verify the fix')).toEqual({
      command: 'pnpm', args: ['exec', 'vitest', 'run', 'tests/a.spec.ts'],
    })
    expect(extractVerificationCommand('执行 python scripts/check.py --strict --out reports/out.json')).toEqual({
      command: 'python', args: ['scripts/check.py', '--strict', '--out', 'reports/out.json'],
    })
    expect(extractVerificationCommand('Run pnpm test to verify')).toEqual({ command: 'pnpm', args: ['test'] })
    expect(extractVerificationCommand('Run pnpm test in the project root')).toEqual({ command: 'pnpm', args: ['test'] })
    expect(splitCommandLine('node check.js ""')).toEqual(['node', 'check.js', ''])
  })

  it('self-inspect does not flag factory-default unconfigured optional sources, while configured ones still surface', async () => {
    const { inspect } = await import('../src/app/self-inspect.ts')
    const settings = SettingsSchema.parse({
      sources: { qq: { enabled: true, config: { endpoint: 'http://127.0.0.1:3000' } } },
      policy: { sources: { qq: { allowed: [{ id: '10001' }] } } },
    })
    const instances = [
      { id: 'qq', kind: 'qq', enabled: true, config: settings.sources.qq!.config, installed: true },
      { id: 'feishu', kind: 'feishu', enabled: true, config: { cli: '' }, installed: true },
      { id: 'mail', kind: 'mail', enabled: true, config: { address: '' }, installed: true },
    ]
    const health = {
      qq: { state: 'ready', detail: 'ok' },
      feishu: { state: 'paused', detail: 'The Source is on, and its bot lark-cli is not set' },
      mail: { state: 'paused', detail: 'Enter the mail address' },
    } as const
    const fakeStore = { tickets: { list: () => [] }, get: () => undefined } as never
    const codes = inspect(settings, { instances: () => instances } as never, health, fakeStore).gaps.map(g => g.code)
    expect(codes).not.toContain('source_paused')

    // An instance the operator explicitly saved but that is still incomplete still gets named.
    const configuredMail = SettingsSchema.parse({ ...settings, sources: { ...settings.sources, mail: { enabled: true, config: { address: '' } } } })
    // Simulate a stored revision for source:mail via instance config revision awareness: pass a saved revision in settings
    const storeWithRevision = { tickets: { list: () => [] }, get: (key: string) => key === 'settings-block-revision:source:mail' ? 1 : undefined } as never
    const codes2 = inspect(configuredMail, { instances: () => instances } as never, health, storeWithRevision).gaps.map(g => g.code)
    expect(codes2).toContain('source_paused')
  })

  it('poll tags triggers and threads with the instance id so two QQ accounts never collide on id or reply routing', async () => {
    const { poll } = await import('../src/sources/qq.ts')
    const cfg = QqConfigSchema.parse({ endpoint: 'http://127.0.0.1:39997', groups: '7', pollSeconds: 2, privateMessages: true })
    const seenMessages: any[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const u = String(url)
      if (u.endsWith('get_login_info')) return Response.json({ status: 'ok', retcode: 0, data: { user_id: 111 } })
      if (u.endsWith('get_group_list')) return Response.json({ status: 'ok', retcode: 0, data: [{ group_id: 7 }] })
      if (u.endsWith('get_group_msg_history')) return Response.json({ status: 'ok', retcode: 0, data: { messages: [{ message_id: 88, group_id: 7, user_id: 222, time: 1700000000, raw_message: '@111 hi', message: [{ type: 'at', data: { qq: '111' } }, { type: 'text', data: { text: 'hi' } }] }] } })
      return Response.json({ status: 'ok', retcode: 0, data: {} })
    }) as typeof fetch
    const state = new Map<string, unknown>()
    const ctx: any = {
      config: (id: string) => id === 'qq-work' ? cfg : undefined,
      state: { get: (k: string) => state.get(k), set: (k: string, v: unknown) => state.set(k, v) },
      report: () => {},
      receive: (t: any) => { seenMessages.push(t); return { queued: true } },
    }
    const ac = new AbortController()
    const p = poll(ctx, 'qq', 'qq-work', ac.signal)
    try {
      await new Promise(r => setTimeout(r, 400))
    } finally { ac.abort(); await p; globalThis.fetch = realFetch }
    expect(seenMessages.length).toBe(1)
    expect(seenMessages[0]).toMatchObject({ id: 'qq-work:88', source: 'qq-work', threads: [{ source: 'qq-work', id: 'group:7' }], channel: { source: 'qq-work' } })
  })

  it('overview flow counts gate-rejected triggers as filtered rather than evaluated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-v048-flow-'))
    const s = new Store(join(dir, 'o.sqlite'))
    try {
      const now = new Date().toISOString()
      const mk = (id: string) => ({ id, source: 'qq', threads: [{ source: 'qq', id: 'g' }], actor: { source: 'qq', id: '99' }, human: true, at: now, text: '闲聊', meta: {} })
      s.triggers.save(mk('gated-1') as never)
      s.triggers.save(mk('gated-2') as never)
      s.triggers.save(mk('llm-1') as never)
      // Gate-only ignores: kind ignore with reason code not_a_member and no audit.
      s.decisions.save({ id: 'dec-g1', evalId: 'e-g1', threadKey: 'qq:g', triggerIds: ['gated-1'], policyVersion: 'v', at: now, kind: 'ignore', reason: [{ code: 'not_a_member', triggerId: 'gated-1' }], strength: 'inferred' } as never)
      s.decisions.save({ id: 'dec-g2', evalId: 'e-g2', threadKey: 'qq:g', triggerIds: ['gated-2'], policyVersion: 'v', at: now, kind: 'ignore', reason: [{ code: 'not_a_member', triggerId: 'gated-2' }], strength: 'inferred' } as never)
      // Real LLM assessment ignore carries audit.
      s.decisions.save({ id: 'dec-l1', evalId: 'e-l1', threadKey: 'qq:g', triggerIds: ['llm-1'], policyVersion: 'v', at: now, kind: 'ignore', reason: [{ code: 'noRuleMatched' }], strength: 'explicit', audit: { matches: [] } } as never)
      const flow = s.read.flow(new Date(Date.now() - 60_000).toISOString())
      expect(flow.gated).toBe(2)
      expect(flow.judged).toBe(1) // gate-rejected triggers excluded from judged
      const { overview } = await import('../src/app/views/overview.ts')
      const viewHost: any = {
        store: { settings: () => s.settings(), threads: { active: () => [] }, tickets: { open: () => [] }, decisions: { byThread: () => [] }, read: { ...s.read, failingReplies: () => [], droppedSince: () => 0 } },
        sources: { instances: () => [], kind: () => undefined },
      }
      const ov = overview(viewHost, { qq: { state: 'ready', detail: '' } }, 'v', { running: 0, queued: 0 } as never)
      expect(ov.flow).toMatchObject({ received: 3, filtered: 2, gated: 2, triggers: 1, judged: 1, accepted: 0 })
    } finally {
      s.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('ContextArchiver skips superseded sessions and never wakes a plain chat after in-place compaction', async () => {
    const { ContextArchiver } = await import('../src/app/archive.ts')
    const calls: string[] = []
    const steer = async (id: string) => { calls.push(`steer:${id}`) }
    const makeAgent = (id: string, compactNow: () => Promise<object>) => ({
      status: 'idle',
      session: { snapshotEvents: () => [] },
      runMaintenance: () => {},
      ctx: { get: (name: string) => name === 'tokenMeter' ? { contextPressure: () => ({ projectedTokens: 85, contextWindow: 100 }) }
        : name === 'compaction' ? { compactNow: async () => { calls.push(`compact:${id}`); return { ok: true } } } : undefined },
    }) as never
    // 1) Superseded session is skipped by the archiver.
    const oldAgent = makeAgent('chat-old', async () => ({}))
    const superseded = new Set(['chat-old'])
    const host1: any = {
      context: { get: () => undefined },
      managed: () => [{ id: 'chat-old', agent: oldAgent }],
      superseded: (id: string) => superseded.has(id),
      budget: () => ({ enabled: true, percent: 60, archiveMode: 'hybrid', relayMinTurns: 2 }),
      isPlainChat: () => true,
      isChatCoordinator: () => false,
      ticketOf: () => undefined,
      chatRelay: async (id: string) => { calls.push(`relay:${id}`); return { moved: 'chat-new' } },
      compactNow: async () => ({}),
      steer,
      report: () => {},
    }
    const a1 = new ContextArchiver(host1)
    await a1.tick()
    expect(calls).toEqual([])

    // 2) Plain chat compacts in place without steering/waking an idle user conversation.
    calls.length = 0
    const chatAgent = makeAgent('chat-live', async () => ({}))
    const host2: any = {
      ...host1,
      managed: () => [{ id: 'chat-live', agent: chatAgent }],
      superseded: () => false,
      budget: () => ({ enabled: true, percent: 60, archiveMode: 'compact' }),
      chatRelay: undefined,
    }
    const a2 = new ContextArchiver(host2)
    await a2.tick()
    expect(calls).toContain('compact:chat-live')
    expect(calls.some(c => c.startsWith('steer:'))).toBe(false)
  })

  it('moveChatSession refuses to hand over a superseded session a second time', async () => {
    const { SessionRelay } = await import('../src/app/relay.ts')
    const { KV } = await import('../src/kv.ts')
    const kv = new Map<string, unknown>()
    const fakeAgent = {
      id: 'chat-old', status: 'idle', inbox: { nextTurn: [], nextStep: [] },
      session: { header: { agentPreset: 'standard', cwd: '/tmp' }, snapshotEvents: () => [{ type: 'user/message', data: { content: [{ type: 'text', text: 'hi' }] } }] },
    }
    const host: any = {
      context: {
        agents: new Map([['chat-old', fakeAgent]]),
        sessionController: { inspect: async () => ({ events: fakeAgent.session.snapshotEvents() }) },
      },
      store: {
        keys: (fam: { prefix: string }) => [...kv.keys()].filter(k => k.startsWith(fam.prefix)),
        get: (k: string) => kv.get(k),
        set: (k: string, v: unknown) => { kv.set(k, v) },
        atomic: (fn: () => void) => fn(),
      },
      sessions: {
        isChatCoordinator: () => false, sessionModel: () => null, ensureChatRelay: async () => fakeAgent,
        holds: async (_id: string, req: string) => kv.get(`held:${req}`) === true,
        prompt: async (_id: string, req: string) => { kv.set(`held:${req}`, true) },
      },
      relay: { route: (s: string) => s },
      report: () => {},
    }
    const relay = new SessionRelay(host)
    kv.set(KV.sessions.chatRelay('chat-root'), { root: 'chat-root', current: 'chat-current', previous: ['chat-old'], generation: 1, requestId: 'r1', at: new Date().toISOString() })
    ;(relay as unknown as { restoreRoutes(): void }).restoreRoutes()
    const result = await relay.moveChatSession('chat-old', 0.7)
    expect(result).toHaveProperty('refused')
    expect([...kv.keys()].filter(k => k.startsWith(KV.sessions.chatRelay.prefix))).toEqual([KV.sessions.chatRelay('chat-root')])
    expect(kv.get(KV.sessions.chatRelay('chat-root'))).toMatchObject({ current: 'chat-current' })
  })

  it('drainQueue never launches a queued division whose upstream dependencies are not terminal yet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-v048-drain-'))
    const store = new Store(join(dir, 'o.sqlite'))
    store.saveSettings({ ...store.settings(), routing: { ...store.settings().routing, multiSession: 'auto', maxSessions: 5, globalMaxActive: 10 }, executor: { ...store.settings().executor, divisionAutoVerify: false } })
    try {
      const launched: string[] = []
      const host: any = {
        context: { agents: new Map() },
        store,
        masterId: 'm',
        relay: { route: (s: string) => s },
        sessions: {
          prompt: async () => {},
          holds: async () => true,
          ensureDivision: async () => ({}),
          isChatCoordinator: () => false,
        },
      }
      const { DivisionCoordinator } = await import('../src/app/divisions.ts')
      const { KV } = await import('../src/kv.ts')
      const dc = new DivisionCoordinator(host) as any
      const mkDiv = (divisionId: string, dependsOn: string[], status: string, result?: string) => ({
        divisionId, title: divisionId, brief: divisionId, dependsOn, slot: 0, sessionId: `s-${divisionId}`, previousSessions: [], generation: 1, revision: 1,
        status, ...(result ? { result } : {}), deliveredEventIds: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      })
      store.set(KV.sessions.divisions('task-q'), {
        taskId: 'task-q', title: 'q', originSessionId: 'o1', planKey: 'pk', directory: dir, complexity: { hard: true }, maxSessions: 5,
        slots: { a: 0, b: 1 },
        divisions: [mkDiv('a', [], 'running'), mkDiv('b', ['a'], 'queued')],
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      } as never)
      dc.launchDivision = async (_p: unknown, div: { divisionId: string }) => { launched.push(div.divisionId) }
      await dc.drainQueue()
      expect(launched).not.toContain('b')
      // Once upstream a completes with a real result, drainQueue launches b with that real result (not a placeholder).
      store.atomic(() => {
        const p = store.get(KV.sessions.divisions('task-q')) as any
        p.divisions.find((d: any) => d.divisionId === 'a').status = 'completed'
        p.divisions.find((d: any) => d.divisionId === 'a').result = 'upstream real output'
        store.set(KV.sessions.divisions('task-q'), p)
      })
      let capturedOutputs: unknown
      dc.launchDivision = async (_p: unknown, div: { divisionId: string }, outputs: unknown) => { launched.push(div.divisionId); capturedOutputs = outputs }
      await dc.drainQueue()
      expect(launched).toContain('b')
      expect(capturedOutputs).toMatchObject([{ divisionId: 'a', result: 'upstream real output' }])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
