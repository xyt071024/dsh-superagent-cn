/** Regression tests for v0.4.3: Agent Teams coexistence guard, Windows subagent pwsh/glob parity, parent ID addressing hint, and pwsh wait guard. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { ROUTER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const c of contexts.splice(0)) await c.fiber.dispose()
})

interface Row { id?: string; name: string; disabled?: { __jsExpr?: string } | boolean; config?: Row[] | { id?: string; plugins?: Row[] } }

async function loadTeamsDisabledExpr(): Promise<string> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (msg: string) => void): Row[]
  }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, opts: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  const rows = applyEntryPatches([], patches, () => {})
  const worker = rows.map(r => r.config as { id?: string; plugins?: Row[] }).find(c => c?.id === WORKER_PRESET)!
  const teams = worker.plugins!.find(r => r.id === 'teams')!
  return typeof teams.disabled === 'object' && teams.disabled !== null && '__jsExpr' in teams.disabled ? String(teams.disabled.__jsExpr) : ''
}

describe('v0.4.3 Agent Teams coexistence, Windows shell/subagent parity & addressing', () => {
  it('disables preset-local teams group whenever host root already provides or enables Agent Teams', async () => {
    const expr = await loadTeamsDisabledExpr()
    expect(expr.length).toBeGreaterThan(0)
    const evalDisabled = new Function('ctx', `return (${expr})`) as (ctx: unknown) => boolean

    expect(evalDisabled({ root: { get: () => undefined, loader: { entries: () => [] } } })).toBe(false)
    expect(evalDisabled({ root: { get: (k: string) => k === 'agentTeams' ? {} : undefined, loader: { entries: () => [] } } })).toBe(true)
    expect(evalDisabled({
      root: {
        get: () => undefined,
        loader: { entries: () => [{ disabled: false, options: { name: '@deepseek-ai/dsh-experimental-tool-agent-team' } }] },
      },
    })).toBe(true)
    expect(evalDisabled({
      root: {
        get: () => undefined,
        loader: { entries: () => [{ disabled: true, options: { name: '@deepseek-ai/dsh-experimental-agent-team' } }] },
      },
    })).toBe(false)
  })

  it('gives Windows worker subagents pwsh and glob, and injects exact parent session ID for non-Team subagents only', async () => {
    const rootCtx = new Context(); contexts.push(rootCtx)
    const agents = new Map<string, Agent>()
    rootCtx.reflect.provide('agents', { get: (id: string) => agents.get(id), list: () => [...agents.values()] })

    const parentCtx = new Context(); contexts.push(parentCtx)
    const parentSession = Session.create(SessionId('worker-t43'))
    Object.defineProperty(parentSession, 'header', { value: { agentPreset: WORKER_PRESET } })
    agents.set('worker-t43', { id: 'worker-t43', ctx: parentCtx, session: parentSession } as unknown as Agent)

    const manualCtx = new Context(); contexts.push(manualCtx)
    const manualSession = Session.create(SessionId('session-manual-lead-1'))
    Object.defineProperty(manualSession, 'header', { value: { agentPreset: WORKER_PRESET } })
    agents.set('session-manual-lead-1', { id: 'session-manual-lead-1', ctx: manualCtx, session: manualSession } as unknown as Agent)

    const data = new Map<string, unknown>()
    const store = {
      get: (k: string) => data.get(k),
      set: (k: string, v: unknown) => data.set(k, v),
      tickets: { get: (id: string) => id === 't43' ? { id: 't43', status: 'working' } : undefined },
    }
    const sessions = new Sessions({ context: rootCtx, store, effects: { handle: () => {} }, usage: {} } as never)

    // 1) Ticket worker subagent on Windows gets `pwsh` + `glob` and parent session ID prompt hint.
    let allowedTools: string[] = []
    const sections: { name: string; text: () => string }[] = []
    const childCtx = new Context(); contexts.push(childCtx)
    const winTools = new Set(['read', 'read_image', 'glob', 'grep', 'pwsh', 'job_output', 'job_list', 'job_kill', 'web_search', 'skill'])
    childCtx.reflect.provide('tools', {
      get: (name: string) => winTools.has(name) ? { name } : undefined,
      restrict: vi.fn((rule: { allow: string[] }) => { allowedTools = rule.allow; return () => {} }),
      guard: vi.fn(() => () => {}),
    })
    childCtx.reflect.provide('systemPrompt', {
      section: vi.fn((sec: { name: string; text: () => string }) => { sections.push(sec); return () => {} }),
    })
    const childSession = Session.create(SessionId('sub-win-1'))
    Object.defineProperty(childSession, 'header', { value: { parentSession: 'worker-t43' } })
    const childAgent = { id: 'sub-win-1', ctx: childCtx, session: childSession } as unknown as Agent
    agents.set(childAgent.id, childAgent)

    await (sessions as unknown as { limitSubagent(a: Agent): Promise<void> }).limitSubagent(childAgent)
    expect(allowedTools).toEqual(expect.arrayContaining(['pwsh', 'glob', 'read', 'grep']))
    expect(sections.find(s => s.name === 'dsh-superagent-subagent-parent')?.text()).toContain('worker-t43')

    // 2) Subagent spawned from a standalone/manual `dsh-superagent-worker` session also gets exact parent ID hint.
    const manualSections: { name: string; text: () => string }[] = []
    const manualChildCtx = new Context(); contexts.push(manualChildCtx)
    manualChildCtx.reflect.provide('systemPrompt', {
      section: vi.fn((sec: { name: string; text: () => string }) => { manualSections.push(sec); return () => {} }),
    })
    const manualChildSession = Session.create(SessionId('sub-manual-1'))
    Object.defineProperty(manualChildSession, 'header', { value: { parentSession: 'session-manual-lead-1' } })
    const manualChild = { id: 'sub-manual-1', ctx: manualChildCtx, session: manualChildSession } as unknown as Agent
    agents.set(manualChild.id, manualChild)

    await (sessions as unknown as { limitSubagent(a: Agent): Promise<void> }).limitSubagent(manualChild)
    expect(manualSections.find(s => s.name === 'dsh-superagent-subagent-parent')?.text()).toContain('session-manual-lead-1')
  })

  it('guards pwsh Start-Sleep and over-30s waits on router sessions alongside bash', async () => {
    const rootCtx = new Context(); contexts.push(rootCtx)
    const agents = new Map<string, Agent>()
    rootCtx.reflect.provide('agents', { get: (id: string) => agents.get(id), list: () => [...agents.values()] })
    rootCtx.reflect.provide('agentPresets', { presetForSession: () => ROUTER_PRESET })

    const data = new Map<string, unknown>()
    const store = {
      get: (k: string) => data.get(k),
      set: (k: string, v: unknown) => data.set(k, v),
      keys: () => [...data.keys()],
      tickets: { get: () => undefined },
      settings: () => ({ routing: { maxSessions: 5, difficultyThreshold: 60, thinking: 'auto' } }),
    }
    const sessions = new Sessions({
      context: rootCtx,
      store,
      prompts: { current: () => ({ revision: 1, config: {} }), version: () => ({ revision: 1, config: {} }), compose: () => '', skills: () => [] },
      effects: { handle: () => {}, enqueue: () => {}, idle: async () => {}, pending: () => 0 },
      health: { ok: () => {}, degrade: () => {}, set: () => {} },
      masterId: 'master-session',
      lifetime: new AbortController().signal,
      usage: { record: () => {} },
      closing: () => false,
      environment: () => [],
      tools: () => [],
    } as never)

    let guardFn: ((exec: { name: string; arguments: unknown }) => string | undefined) | undefined
    const coordCtx = new Context(); contexts.push(coordCtx)
    coordCtx.reflect.provide('systemPrompt', { section: () => () => {} })
    coordCtx.reflect.provide('skills', { register: () => () => {} })
    coordCtx.reflect.provide('tools', {
      register: () => () => {},
      get: () => ({ name: 'pwsh' }),
      view: () => ({ restrictableNames: new Set(['read', 'pwsh', 'job_output']) }),
      restrict: vi.fn(() => () => {}),
      guard: vi.fn((fn: (exec: { name: string; arguments: unknown }) => string | undefined) => { guardFn = fn; return () => {} }),
    })
    const coordSession = Session.create(SessionId('chat-win-coord'))
    Object.defineProperty(coordSession, 'header', { value: { agentPreset: ROUTER_PRESET } })
    const coord = { id: 'chat-win-coord', status: 'idle', ctx: coordCtx, session: coordSession } as unknown as Agent
    agents.set(coord.id, coord)
    data.set(KV.sessions.chatCoordinator(coord.id), true)

    await (sessions as unknown as { decorate(a: Agent): Promise<void> }).decorate(coord)
    expect(guardFn).toBeDefined()
    expect(guardFn!({ name: 'pwsh', arguments: { command: 'Start-Sleep -Seconds 8' } })).toContain('end the turn')
    expect(guardFn!({ name: 'pwsh', arguments: { command: 'Get-ChildItem', timeoutMs: 60000 } })).toContain('end the turn')
    expect(guardFn!({ name: 'pwsh', arguments: { command: 'Get-ChildItem', timeoutMs: 5000 } })).toBeUndefined()
  })
})
