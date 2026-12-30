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
})
