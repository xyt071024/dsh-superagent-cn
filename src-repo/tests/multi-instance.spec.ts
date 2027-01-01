/**
 * Checks that one Source kind can carry several accounts.
 *
 * This is what lets a person connect two QQ numbers, a QQ bridge and a WeChat bridge, each with its own endpoint and its
 * own Policy list — the configuration shape the whole multi-connection design rests on.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SourceRegistry } from '../src/sources/registry.ts'
import { QqConfigSchema, oneBotKind, triggerOf } from '../src/sources/qq.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { sourceHealth } from '../src/app/views/sources.ts'
import { settingsView } from '../src/app/views/settings.ts'
import { allowedSender, listedBot, settingsPolicy } from '../src/policy.ts'
import { Setup, setupChanged } from '../src/app/setup.ts'
import { machineOf, Config } from '../src/deployment.ts'
import type { ChannelLinks } from '../src/sources/kind.ts'
import type { Trigger } from '../src/core/index.ts'

/** A QQ kind built the way the plugin builds it. */
const qqKind = oneBotKind('qq', { zh: 'QQ', en: 'QQ' }, { zh: '', en: '' }, { key: 'X', description: { zh: '', en: '' } })
import { SettingsSchema } from '../src/policy.ts'

/** A registry with the QQ kind installed and the given stored instances. */
function registry(sources: Record<string, { enabled?: boolean; config?: Record<string, unknown> }>) {
  const settings = SettingsSchema.parse({ sources })
  const board = { claim: () => ({ get: () => undefined, set: () => undefined, release: () => undefined }) }
  const list = new SourceRegistry(() => settings, board as never)
  list.register(qqKind)
  return list
}

describe('instance identity', () => {
  it('treats a bare kind id as that kind', () => {
    const list = registry({ qq: { config: { endpoint: 'http://a:1' } } })
    expect(list.kind('qq')?.kind).toBe('qq')
  })

  it('treats a suffixed id as the same kind', () => {
    const list = registry({})
    // `qq-work` is a second QQ account, not an unknown Source.
    expect(list.kind('qq-work')?.kind).toBe('qq')
    expect(list.kind('qq-work-wx')?.kind).toBe('qq')
  })

  it('does not invent a kind from an unknown prefix', () => {
    const list = registry({})
    expect(list.kind('ghost-work')).toBeUndefined()
    expect(list.kind('missingsuffix')).toBeUndefined()
  })
})

describe('instances', () => {
  it('lists the bare instance when no suffix is stored', () => {
    const list = registry({ qq: { config: { endpoint: 'http://a:1' } } })
    const ids = list.instances().map(instance => instance.id)
    // One account must not appear twice just because the kind could hold several.
    expect(ids).toEqual(['qq'])
  })

  it('lists one instance per stored suffix, and drops the bare one', () => {
    const list = registry({
      'qq-work': { config: { endpoint: 'http://work:3000' } },
      'qq-wx': { config: { endpoint: 'http://wx:11229' } },
    })
    const instances = list.instances()
    // Alphabetical by id, so the list is stable however the store returns its keys.
    expect(instances.map(instance => instance.id)).toEqual(['qq-work', 'qq-wx'])
    expect(instances.every(instance => instance.kind === 'qq')).toBe(true)
    expect(instances.every(instance => instance.installed)).toBe(true)
  })

  it('keeps each instance own configuration', () => {
    const list = registry({
      'qq-work': { config: { endpoint: 'http://work:3000', pollSeconds: 5 } },
      'qq-wx': { config: { endpoint: 'http://wx:11229', pollSeconds: 9 } },
    })
    const byId = new Map(list.instances().map(instance => [instance.id, instance.config]))
    expect(byId.get('qq-work')).toMatchObject({ endpoint: 'http://work:3000', pollSeconds: 5 })
    expect(byId.get('qq-wx')).toMatchObject({ endpoint: 'http://wx:11229', pollSeconds: 9 })
  })

  it('reports a disabled instance as disabled without hiding its sibling', () => {
    const list = registry({
      'qq-work': { enabled: false, config: { endpoint: 'http://work:3000' } },
      'qq-wx': { enabled: true, config: { endpoint: 'http://wx:11229' } },
    })
    const byId = new Map(list.instances().map(instance => [instance.id, instance.enabled]))
    expect(byId.get('qq-work')).toBe(false)
    expect(byId.get('qq-wx')).toBe(true)
  })

  it('lists a stored instance of an uninstalled kind as not installed', () => {
    // A profile that removed the plugin must still show what was configured, not silently forget it.
    const list = registry({ 'ghost-xx': { config: {} } })
    const orphan = list.instances().find(instance => instance.id === 'ghost-xx')
    expect(orphan?.installed).toBe(false)
  })
})

describe('validation', () => {
  it('validates a suffixed instance against its kind schema', () => {
    const list = registry({})
    const value = list.validate('qq-work', { enabled: true, config: { endpoint: 'http://work:3000' } })
    // A suffixed id must not be rejected as an unknown Source.
    expect(QqConfigSchema.parse(value.config).endpoint).toBe('http://work:3000')
  })

  it('rejects a configuration the kind cannot parse', () => {
    const list = registry({})
    expect(() => list.validate('qq-work', { enabled: true, config: { endpoint: 'not-a-url' } })).toThrow()
  })
})

describe('suffixed instances across the full receive and reply pipeline', () => {
  const links: ChannelLinks = { ticket: () => undefined, trigger: () => undefined } as unknown as ChannelLinks
  const msg = { message_id: 5, group_id: 7, user_id: 10001, time: 1700000000,
    message: [{ type: 'at', data: { qq: '1' } }, { type: 'text', data: { text: '干活' } }] }

  function fullRegistry(settingsPatch: Record<string, unknown>) {
    const settings = SettingsSchema.parse(settingsPatch)
    const board = new HealthBoard()
    const list = new SourceRegistry(() => settings, board)
    list.register(qqKind)
    return { settings, board, list }
  }

  it('evaluates scope, channelAllowed, link, repliesTo and threadContext against the instance itself', () => {
    const { list } = fullRegistry({
      sources: {
        qq: { enabled: true, config: { endpoint: 'http://a:3000', observeAll: false } },
        'qq-work': { enabled: true, config: { endpoint: 'http://work:3000', observeAll: true } },
      },
    })
    expect(list.scope({ source: 'qq-work', meta: { scope: 'group' } })).toEqual({ listened: true, observed: true, row: 'group' })
    expect(list.scope({ source: 'qq-work', meta: { scope: 'private' } })).toEqual({ listened: true, observed: false, row: 'private' })
    expect(list.channelAllowed({ source: 'qq-work', address: { group: '7' } })).toBe(true)
    expect(list.link({ source: 'qq-work', thread: 'group:7', address: { group: '7' } }, links).url).toContain('7')

    const trigger = triggerOf({ ...msg, message: [{ type: 'reply', data: { id: '99' } }, ...msg.message] }, QqConfigSchema.parse({}), '1', 'qq-work')!
    expect(trigger.source).toBe('qq-work')
    expect(trigger.actor.source).toBe('qq-work')
    expect(trigger.threads[0]).toEqual({ source: 'qq-work', id: 'group:7' })
    expect(trigger.id.startsWith('qq-work:')).toBe(true)
    expect(list.repliesTo(trigger)).toBe(`qq-work:${trigger.meta.replyToId}`)
    // Bare qq keeps its historical id prefix and reply target.
    const bare = triggerOf({ ...msg, message: [{ type: 'reply', data: { id: '99' } }, ...msg.message] }, QqConfigSchema.parse({}), '1')!
    expect(bare.id).toBe('qq:5')
    expect(list.repliesTo(bare)).toBe('qq:99')
    // threadContext reads through the instance's own endpoint, not bare qq's.
    const ctx = list.threadContext(trigger, SettingsSchema.parse({
      sources: { qq: { enabled: true, config: { endpoint: 'http://a:3000' } }, 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } },
    }))
    expect(ctx).toBeDefined()

    // Disabling only the second account must not affect bare qq or keep the second account listening.
    const off = fullRegistry({
      sources: {
        qq: { enabled: true, config: { endpoint: 'http://a:3000' } },
        'qq-work': { enabled: false, config: { endpoint: 'http://work:3000' } },
      },
    })
    expect(off.list.scope({ source: 'qq-work', meta: { scope: 'group' } }).listened).toBe(false)
    expect(off.list.channelAllowed({ source: 'qq-work', address: { group: '7' } })).toBe(false)
    expect(off.list.scope({ source: 'qq', meta: { scope: 'group' } }).listened).toBe(true)
  })

  it('resolves per-instance policy allowlists with fallback to the kind policy', () => {
    const settings = SettingsSchema.parse({
      sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } },
      policy: { sources: { qq: { allowed: [{ id: '10001' }] }, 'qq-work': { allowed: [{ id: '20002' }] } } },
    })
    expect(allowedSender(settings, { source: 'qq-work', id: '20002' })?.id).toBe('20002')
    // A person listed only on the main account is not silently authorized on the second account's own list.
    expect(allowedSender(settings, { source: 'qq-work', id: '10001' })).toBeUndefined()
    // When the second account has no policy section of its own, it inherits the kind's list instead of trusting nobody.
    const fallback = SettingsSchema.parse({
      sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } },
      policy: { sources: { qq: { allowed: [{ id: '10001' }] } } },
    })
    expect(allowedSender(fallback, { source: 'qq-work', id: '10001' })?.id).toBe('10001')
    expect(listedBot(SettingsSchema.parse({ policy: { sources: { qqbot: { allowed: [], bots: [{ id: 'cli_1' }] } } } }), { source: 'qqbot-work', id: 'cli_1' })?.id).toBe('cli_1')

    const { list } = fullRegistry({
      sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } },
      policy: { sources: { 'qq-work': { allowed: [{ id: '20002' }] } } },
    })
    expect(list.policyPart('qq-work')?.allowed.map(entry => entry.id)).toEqual(['20002'])
    const validated = list.validatePolicy({ 'qq-work': { allowed: [{ id: '12345' }] } })
    expect(validated['qq-work']!.allowed.map(entry => entry.id)).toEqual(['12345'])
    expect(() => list.validatePolicy({ 'qq-work': { allowed: [{ id: 'not-a-qq-number' }] } })).toThrow()

    // Gate a direct message from an allow-listed sender on qq-work: must pass as explicit, not source_not_installed.
    const policy = settingsPolicy(settings, list)
    const trigger = triggerOf({ message_id: 77, user_id: 20002, time: 1700000000, message: [{ type: 'text', data: { text: '在吗' } }] },
      QqConfigSchema.parse({}), '1', 'qq-work')!
    const thread: never = { key: 'qq-work:private:20002', subscriptions: [], pending: [], context: [] } as never
    expect(policy.gate(trigger, thread, [])).toMatchObject({ admissible: true, strength: 'explicit' })
  })

  it('reports instance health to its own health entry without crashing or polluting the bare kind entry', () => {
    const settings = SettingsSchema.parse({
      sources: { qq: { enabled: true, config: { endpoint: 'http://a:3000' } }, 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } },
    })
    const board = new HealthBoard()
    const list = new SourceRegistry(() => settings, board)
    list.register(qqKind)
    // Populate instances so per-instance health entries are claimed before the poller reports.
    list.instances()
    const ctx = sourceContextOf({ sources: list } as unknown as SourceContextDeps, qqKind)
    expect(() => ctx.report('qq-work', { state: 'ready', detail: 'work ok' })).not.toThrow()
    expect(() => ctx.report('qq', { state: 'error', detail: 'main down' })).not.toThrow()
    // Undeclared kinds still throw.
    expect(() => ctx.report('github', { state: 'ready', detail: '' })).toThrow('has no health entry')
    const health = board.all
    const byId = new Map(list.instances().map(item => [item.id, item]))
    expect(sourceHealth(list, byId.get('qq-work')! as never, health).health[0]).toMatchObject({ state: 'ready', detail: 'work ok' })
    expect(sourceHealth(list, byId.get('qq')! as never, health).health[0]).toMatchObject({ state: 'error', detail: 'main down' })
  })

  it('stores instance health changes for suffixed instances in setupChanged and settings views', () => {
    const base = SettingsSchema.parse({ sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://work:3000' } } } })
    const changed = SettingsSchema.parse({ sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://other:3000' } } } })
    expect(setupChanged(base, changed)).toBe(true)

    const board = new HealthBoard()
    const list = new SourceRegistry(() => base, board)
    list.register(qqKind)
    const store = { settings: () => base, blockRevision: () => 0, get: () => undefined } as never
    const view = settingsView(store, list, {}, {}, '/tmp')
    expect(view.sources.find(s => s.id === 'qq-work')?.restarts).toEqual(['endpoint', 'token'])
    expect(view.sources.find(s => s.id === 'qq-work')?.policy?.rows?.length).toBeGreaterThan(0)
  })

  it('checks a suffixed OneBot instance in Setup.checkAccounts instead of falling through to GitHub checks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-setup-multi-'))
    try {
      const machine = machineOf(Config({ stateDir: dir }))
      const settings = SettingsSchema.parse({ sources: { 'qq-work': { enabled: true, config: { endpoint: 'http://127.0.0.1:39996', token: '' } } } })
      const setup = new Setup({ settings: () => settings, context: {} as never, machine, lifetime: new AbortController().signal, restart: () => {} })
      await expect(setup.checkAccounts('source:qq-work', settings)).rejects.toMatchObject({ code: 'onebotUnreachable' })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
