/** Regression tests for v0.4.2: isolated `agentTeams` resolution in `limitSubagent` and preserving profile extension tools. */
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KV } from '../src/kv.ts'
import { resolvePresetService } from '../src/executor/dsh.ts'
import { ROUTER_PRESET, Sessions, WORKER_PRESET } from '../src/app/sessions.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const c of contexts.splice(0)) await c.fiber.dispose()
})

describe('v0.4.2 isolated agentTeams and profile extension tools', () => {
  it('resolves isolated agentTeams from parent worker scope in limitSubagent to guard reviewers', async () => {
    const rootCtx = new Context(); contexts.push(rootCtx)
    const agents = new Map<string, Agent>()
    rootCtx.reflect.provide('agents', { get: (id: string) => agents.get(id), list: () => [...agents.values()] })

    // Host root `rootCtx` deliberately provides NO `agentTeams` (matching `isolate: { agentTeams: true }`).
    const parentCtx = new Context(); contexts.push(parentCtx)
    const isolatedTeams = {
      tryMembership: vi.fn((a: Agent) => a.id === 'sub-reviewer'
        ? { name: 'reviewer-1', role: 'teammate', root: {} as Agent }
        : undefined),
    }
    parentCtx.reflect.provide('agentTeams', isolatedTeams)
    const parentSession = Session.create(SessionId('worker-t42'))
    Object.defineProperty(parentSession, 'header', { value: { agentPreset: WORKER_PRESET } })
    agents.set('worker-t42', { id: 'worker-t42', ctx: parentCtx, session: parentSession } as unknown as Agent)

    const ticket = { id: 't42', review: { state: 'pending', reviewer: 'reviewer-1' } }
    const data = new Map<string, unknown>()
    const store = {
      get: (k: string) => data.get(k),
      set: (k: string, v: unknown) => data.set(k, v),
      tickets: { get: (id: string) => id === 't42' ? ticket : undefined },
    }
    const sessions = new Sessions({ context: rootCtx, store, effects: { handle: () => {} }, usage: {} } as never)

    const guards: ((exec: { name: string }) => string | undefined)[] = []
    const childCtx = new Context(); contexts.push(childCtx)
    childCtx.reflect.provide('tools', {
      get: () => undefined,
      restrict: vi.fn(() => () => {}),
      guard: vi.fn((fn: (exec: { name: string }) => string | undefined) => { guards.push(fn); return () => {} }),
    })
    const childSession = Session.create(SessionId('sub-reviewer'))
    Object.defineProperty(childSession, 'header', { value: { parentSession: 'worker-t42' } })
    const childAgent = { id: 'sub-reviewer', ctx: childCtx, session: childSession } as unknown as Agent
    agents.set('sub-reviewer', childAgent)

    await (sessions as unknown as { limitSubagent(a: Agent): Promise<void> }).limitSubagent(childAgent)

    expect(isolatedTeams.tryMembership).toHaveBeenCalledWith(childAgent)
    expect(guards).toHaveLength(1)
    expect(guards[0]!({ name: 'read' })).toBeUndefined()
    expect(guards[0]!({ name: 'write' })).toContain('read-only')
  })

  it('preserves user-installed profile tools (memory/session-query/MCP) in interactive chat coordinator and division sessions', async () => {
    const rootCtx = new Context(); contexts.push(rootCtx)
    const agents = new Map<string, Agent>()
    rootCtx.reflect.provide('agents', { get: (id: string) => agents.get(id), list: () => [...agents.values()] })
    rootCtx.reflect.provide('agentPresets', {
      presetForSession: (s: { header?: { agentPreset?: string } }) => s.header?.agentPreset ?? null,
    })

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
      divisionTools: () => [],
    } as never)

    const restricted: Record<string, string[]> = {}
    const makeAgent = (id: string, preset: string, restrictable: string[]): Agent => {
      const agentCtx = new Context(); contexts.push(agentCtx)
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('tools', {
        register: () => () => {},
        get: (name: string) => restrictable.includes(name) ? { name } : undefined,
        view: () => ({ restrictableNames: new Set(restrictable) }),
        restrict: vi.fn((rule: { allow: string[] }) => { restricted[id] = rule.allow; return () => {} }),
        guard: vi.fn(() => () => {}),
      })
      const session = Session.create(SessionId(id))
      Object.defineProperty(session, 'header', { value: { agentPreset: preset } })
      return { id, status: 'idle', ctx: agentCtx, session, events: { on: () => () => {} } } as unknown as Agent
    }

    const decorate = (agent: Agent) => (sessions as unknown as { decorate(a: Agent): Promise<void> }).decorate(agent)
    const globalTools = [
      'read', 'write', 'edit', 'bash', 'glob', 'grep', 'skill', 'job_output',
      'plan_mode', 'plugin_market', 'workflow_run', 'run_code',
      'memory_remember', 'memory_search', 'session_search', 'mcp_custom_query',
    ]

    // 1) Interactive chat coordinator (`dsh-superagent-router`)
    const coord = makeAgent('chat-lead-1', ROUTER_PRESET, globalTools)
    agents.set(coord.id, coord)
    await decorate(coord)
    expect(restricted['chat-lead-1']).toEqual(expect.arrayContaining(['read', 'bash', 'memory_remember', 'memory_search', 'session_search', 'mcp_custom_query']))
    expect(restricted['chat-lead-1']).not.toContain('write')
    expect(restricted['chat-lead-1']).not.toContain('plan_mode')
    expect(restricted['chat-lead-1']).not.toContain('plugin_market')
    expect(restricted['chat-lead-1']).not.toContain('run_code')

    // 2) Division session (`dsh-superagent-worker`)
    data.set(KV.sessions.divisionOwner('div-session-1'), { taskId: 'task-1', divisionId: 'div-1' })
    const div = makeAgent('div-session-1', WORKER_PRESET, globalTools)
    agents.set(div.id, div)
    await decorate(div)
    expect(restricted['div-session-1']).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'memory_remember', 'memory_search', 'session_search', 'mcp_custom_query']))
    expect(restricted['div-session-1']).not.toContain('plan_mode')
    expect(restricted['div-session-1']).not.toContain('plugin_market')
    expect(restricted['div-session-1']).not.toContain('run_code')
  })

  it('resolves agentTeams through agentPresets.serviceFor when neither rootCtx nor agent.ctx exposes the isolated group', () => {
    const rootCtx = new Context(); contexts.push(rootCtx)
    const workerCtx = new Context(); contexts.push(workerCtx)
    const liveTeams = { listMembers: vi.fn(() => [{ id: 'w1', name: 'lead', role: 'lead', status: 'running' }]) }
    const worker = { id: 'w1', ctx: workerCtx } as unknown as Agent
    rootCtx.reflect.provide('agentPresets', {
      serviceFor: vi.fn((a: Agent, name: string) => a === worker && name === 'agentTeams' ? liveTeams : undefined),
    })

    const resolved = resolvePresetService<typeof liveTeams>(rootCtx, worker, 'agentTeams')
    expect(resolved).toBe(liveTeams)
    expect(resolved?.listMembers()).toHaveLength(1)
  })
})
