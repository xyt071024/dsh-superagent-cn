import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { ONE_BOT_KINDS, oneBotKind } from '../src/sources/qq.ts'
import { hasSettledWorkIntent } from '../src/core/evals.ts'
import type { Trigger } from '../src/core/index.ts'
import { resolveOneBot } from '../src/deployment.ts'
import { runRestApi } from '../src/app/integrations.ts'

let h: Host
const realFetch = globalThis.fetch

function oneBotFetchMock(sent: { action: string; params: Record<string, unknown> }[]) {
  return vi.fn(async (input: unknown, init?: { body?: string }) => {
    const url = String(input)
    if (url.startsWith('https://api.github.com/') || url.startsWith('https://github.com/') || url.startsWith('https://bots.qq.com/')) {
      return new Response('{"status":"ok"}', { status: 200 })
    }
    const action = url.slice(url.lastIndexOf('/') + 1)
    const params = init?.body ? JSON.parse(init.body) as Record<string, unknown> : {}
    sent.push({ action, params })
    if (action === 'get_login_info') {
      return Response.json({ status: 'ok', retcode: 0, data: { user_id: 10001, nickname: 'bot' } })
    }
    if (action === 'send_msg' || action === 'send_group_msg' || action === 'send_private_msg') {
      return Response.json({ status: 'ok', retcode: 0, data: { message_id: 555 } })
    }
    // get_group_msg_history / get_friend_msg_history / get_msg
    return Response.json({ status: 'ok', retcode: 0, data: { messages: [], message: [] } })
  })
}

beforeEach(async () => {
  // Start with GitHub completely unconfigured (no repository and no gh CLI): `setup.configured()` stays false for the whole test.
  h = await startRuntime(store => {
    const settings = store.settings()
    store.saveSettings({ ...settings, sources: { ...settings.sources, github: { enabled: true, config: { repository: '', cli: '' } } } })
  })
  const spec = ONE_BOT_KINDS[0]
  const qq = oneBotKind(spec.kind, spec.title, spec.description, spec.variable)
  if (!h.runtime.sources.kind('qq')) h.runtime.sources.register(qq)
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({
    ...settings,
    sources: {
      ...settings.sources,
      qq: { enabled: true, config: { endpoint: 'http://127.0.0.1:39999', token: 'tok-qq', groups: '', privateMessages: true, observeAll: false, pollSeconds: 3600 } },
    },
    policy: {
      ...settings.policy,
      sources: {
        ...settings.policy.sources,
        qq: { allowed: [{ id: '20002' }] },
      },
    },
  })
  h.runtime.engine.policyChanged('test-qq-policy-before', 'test-qq-policy-after', new Map())
})

afterEach(async () => {
  globalThis.fetch = realFetch
  await h.stop()
})

it('evaluates, executes and replies to an allow-listed QQ request via Outbox without GitHub configured', async () => {
  const sent: { action: string; params: Record<string, unknown> }[] = []
  globalThis.fetch = oneBotFetchMock(sent) as unknown as typeof fetch

  // Simulate GitHub being unconfigured: setup still reports unconfigured, while runtime stays ready.
  expect(h.runtime.configured()).toBe(false) // GitHub is NOT configured — the whole flow below runs without it.
  expect(h.runtime.health.runtime?.state).toBe('ready')

  const trigger: Trigger = {
    id: 'qq-trigger-fast-1',
    source: 'qq',
    threads: [{ source: 'qq', id: 'private:20002' }],
    actor: { source: 'qq', id: '20002', name: 'TestUser' },
    human: true,
    addressed: 'direct',
    at: new Date().toISOString(),
    text: '帮我写一个 hello world 的 Python 脚本',
    channel: { source: 'qq', thread: 'private:20002', address: { user: '20002' } },
    meta: { user_id: '20002', message_type: 'private' },
  }

  // Turn on explicitFastPath for this deterministic request.
  const s = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...s, eval: { ...s.eval, explicitFastPath: true } })
  h.runtime.engine.policyChanged('fast-path-off', 'fast-path-on', new Map())

  h.runtime.receive(trigger)
  await vi.waitFor(() => {
    expect(h.runtime.store.tickets.list().length).toBe(1)
  }, { timeout: 5000 })

  const ticket = h.runtime.store.tickets.list()[0]!
  // Fast path created the ticket without any router LLM turn.
  expect(ticket.origin.triggerId).toBe(trigger.id)
  // Non-GitHub origin ticket works in a local workspace directory, not a git worktree PR.
  expect(ticket.execution?.directory.split(String.fromCharCode(92)).join('/')).toContain('/work/')

  // Wait for worker session creation; simulate the worker reporting ready with a final answer.
  await vi.waitFor(() => {
    expect(h.agents.has(`worker-${ticket.id}`)).toBe(true)
  }, { timeout: 3000 })

  // Run the actual orchestrator_report tool on the worker session.
  const sessionId = `worker-${ticket.id}`
  await h.runTool(sessionId, 'orchestrator_report', { state: 'ready', summary: '已经写好 hello.py，放在工作目录里了。' })
  await h.runtime.outbox.sent()
  await h.runtime.sendReplies()

  const outbound = sent.filter(item => item.action.startsWith('send_'))
  expect(outbound.length).toBeGreaterThan(0)
  // Private messages go to the exact sender QQ number, and text is sent as a OneBot text segment.
  expect(outbound[0]!.params.user_id).toBe(20002)
  const texts = outbound.map(item => String(((item.params.message as { data?: { text?: string } }[] | undefined)?.[0]?.data?.text) ?? ''))
  expect(texts.some(text => text.includes('已经写好 hello.py'))).toBe(true)
})

it('does not treat chit-chat as actionable work for the explicit fast path', () => {
  expect(hasSettledWorkIntent('你太可爱了')).toBe(false)
  expect(hasSettledWorkIntent('在吗')).toBe(false)
  expect(hasSettledWorkIntent('@bot 在吗')).toBe(false)
  expect(hasSettledWorkIntent('帮我修复登录页按钮点不动的 bug')).toBe(true)
  expect(hasSettledWorkIntent('请新增一个导出 CSV 的接口')).toBe(true)
})

it('saves a QQ source whose gateway is running but not logged into QQ yet (scan-after-save, no restart)', async () => {
  const realF = globalThis.fetch
  globalThis.fetch = vi.fn(async (url: unknown) => {
    if (String(url).endsWith('/get_login_info')) {
      // Offline NapCat/Lagrange: HTTP 200, status failed / retcode 1404 (not logged in).
      return Response.json({ status: 'failed', retcode: 1404, wording: '未登录' })
    }
    return Response.json({ status: 'ok', retcode: 0, data: {} })
  }) as unknown as typeof fetch
  try {
    // Must NOT throw onebotFailed/unreachable; scan-after-save is now supported.
    await expect(resolveOneBot({ kind: 'qq', config: { endpoint: 'http://127.0.0.1:39999' } })).resolves.toBeUndefined()

    const qq = h.runtime.store.settings().sources.qq!
    const result = await h.runtime.settings.save('source:qq', { ...qq, config: { ...qq.config, endpoint: 'http://127.0.0.1:39998' } }, h.runtime.store.blockRevision('source:qq'), 'panel')
    expect(result.saved).toBe(true)
    expect(result.restarting).toBe(false)
  } finally { globalThis.fetch = realF }
})

it('uses REST token mode for GitHub without the gh binary (runRestApi parses args and jq)', async () => {
  const calls: { url: string; auth?: string }[] = []
  globalThis.fetch = vi.fn(async (url: unknown, init?: { headers?: Record<string, string> }) => {
    calls.push({ url: String(url), auth: init?.headers?.Authorization })
    return Response.json({ full_name: 'owner/repo', permissions: { push: true } })
  }) as unknown as typeof fetch
  const out = await runRestApi('ghp_test_token', ['api', 'repos/owner/repo', '--jq', '{name: .full_name, push: .permissions.push}'])
  expect(JSON.parse(out)).toEqual({ name: 'owner/repo', push: true })
  expect(calls[0]!.url).toBe('https://api.github.com/repos/owner/repo')
  expect(calls[0]!.auth).toBe('Bearer ghp_test_token')
})
