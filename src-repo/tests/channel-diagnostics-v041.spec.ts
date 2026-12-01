import { createServer as createHttpServer } from 'node:http'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Config,
  classifyFeishuAuthFailure,
  githubAuthEnvironment,
  machineOf,
  parseGhHostsToken,
  resolveDeployment,
  resolveFeishuBot,
  resolveGithubTokenFallback,
  type Machine,
  type Probe,
} from '../src/deployment.ts'
import { Commands } from '../src/infra/commands.ts'
import { probeSource } from '../src/app/source-probe.ts'
import { inspect } from '../src/app/self-inspect.ts'
import { setupStepStatus } from '../src/app/views/sources.ts'
import { assessOneBotInbound } from '../src/sources/qq.ts'
import { Store } from '../src/app/store.ts'
import { KV } from '../src/kv.ts'
import { SettingsSchema } from '../src/policy.ts'
import type { SourceInstance } from '../src/sources/kind.ts'

const win = process.platform === 'win32'
const dirs: string[] = []
const makeTemp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}
const nodeBin = (file: string, js: string): string => {
  const script = `${file}.mjs`
  writeFileSync(script, js)
  if (win) {
    const target = `${file}.cmd`
    writeFileSync(target, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
    return target
  }
  writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(file, 0o755)
  return file
}
const machineIn = (dir: string): Machine => machineOf(Config({ stateDir: join(dir, 'state') }))

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('v0.4.1 GitHub GH_TOKEN / hosts.yml equivalent credential support', () => {
  it('falls back to GH_TOKEN when gh api user fails without token, keeps deployment JSON secret-free, and feeds Commands dynamically', async () => {
    const dir = makeTemp('gh-token-')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    nodeBin(join(dir, 'bin', 'gh'), 'process.exit(0)')
    const calls: Array<{ argv: string[]; env?: Record<string, string> }> = []
    const probe: Probe = async (argv, env) => {
      calls.push({ argv, env })
      const cmd = argv.slice(1).join(' ')
      if (!env?.GH_TOKEN) throw new Error('please run: gh auth login')
      if (cmd === 'api user') return JSON.stringify({ login: 'Agent-Bot', id: 42 })
      if (cmd.startsWith('api repos/acme/widgets')) return JSON.stringify({ name: 'acme/widgets', push: true })
      throw new Error(`unexpected args: ${cmd}`)
    }

    const deployment = await resolveDeployment(
      machineIn(dir),
      { repository: 'acme/widgets', cli: 'gh' },
      probe,
      join(dir, 'bin'),
      { GH_TOKEN: 'gho_example_token_123456' },
    )
    expect(deployment.repository).toBe('acme/widgets')
    expect(deployment.github.login).toBe('Agent-Bot')
    // 令牌绝不能出现在可序列化的部署结构中，防止泄露至面板状态或日志。
    expect(JSON.stringify(deployment)).not.toContain('gho_example_token_123456')
    expect(Object.keys(deployment.github).sort()).toEqual(['cli', 'login', 'noreply'])
    // 首次未带令牌试探失败后，第二次显式注入 GH_TOKEN 通过，且仓库权限校验沿用同一令牌。
    expect(calls).toHaveLength(3)
    expect(calls[0]!.env?.GH_TOKEN).toBeUndefined()
    expect(calls[1]!.env?.GH_TOKEN).toBe('gho_example_token_123456')
    expect(calls[2]!.env?.GH_TOKEN).toBe('gho_example_token_123456')
    // 内存态 WeakMap 可供 Commands 动态获取令牌；原生已登录部署则返回 undefined。
    expect(githubAuthEnvironment(deployment)).toEqual({ GH_TOKEN: 'gho_example_token_123456' })

    const dynamicEnv = () => ({ GH_TOKEN: undefined, ...(githubAuthEnvironment(deployment) ?? {}) })
    const commands = new Commands(() => deployment, dynamicEnv, new AbortController().signal)
    const out = await commands.run(process.execPath, ['-e', 'process.stdout.write(process.env.GH_TOKEN || "")'])
    expect(out).toBe('gho_example_token_123456')
  })

  it('reads oauth_token read-only from hosts.yml when GH_TOKEN is absent and gh refuses config migration', async () => {
    const dir = makeTemp('gh-hosts-')
    const cfgDir = join(dir, 'gh-cfg')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    mkdirSync(cfgDir, { recursive: true })
    writeFileSync(join(cfgDir, 'hosts.yml'), [
      'github.com:',
      '    user: Agent-Bot',
      '    oauth_token: ghp_readonly_hosts_999',
      '    git_protocol: https',
    ].join('\n'))
    nodeBin(join(dir, 'bin', 'gh'), 'process.exit(0)')

    expect(parseGhHostsToken('github.com:\n  oauth_token: "ghp_quoted"\n')).toBe('ghp_quoted')
    expect(resolveGithubTokenFallback({ GH_CONFIG_DIR: cfgDir })).toEqual({
      token: 'ghp_readonly_hosts_999',
      source: 'hosts_file',
    })

    const probe: Probe = async (argv, env) => {
      if (env?.GH_TOKEN !== 'ghp_readonly_hosts_999') {
        throw new Error('failed to write config after migration: Access is denied')
      }
      if (argv.slice(1).join(' ') === 'api user') return JSON.stringify({ login: 'Agent-Bot', id: 7 })
      return JSON.stringify({ name: 'acme/widgets', push: true })
    }
    const deployment = await resolveDeployment(
      machineIn(dir),
      { repository: 'acme/widgets', cli: 'gh' },
      probe,
      join(dir, 'bin'),
      { GH_CONFIG_DIR: cfgDir },
    )
    expect(deployment.github.login).toBe('Agent-Bot')
    expect(githubAuthEnvironment(deployment)).toEqual({ GH_TOKEN: 'ghp_readonly_hosts_999' })
  })

  it('keeps native gh auth untouched (no fallback token injected) when gh api user succeeds directly', async () => {
    const dir = makeTemp('gh-native-')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    nodeBin(join(dir, 'bin', 'gh'), 'process.exit(0)')
    const probe: Probe = async argv => {
      if (argv.slice(1).join(' ') === 'api user') return JSON.stringify({ login: 'Agent-Bot', id: 9 })
      return JSON.stringify({ name: 'acme/widgets', push: true })
    }
    const deployment = await resolveDeployment(
      machineIn(dir),
      { repository: 'acme/widgets', cli: 'gh' },
      probe,
      join(dir, 'bin'),
      { GH_TOKEN: 'personal_should_not_be_used' },
    )
    expect(githubAuthEnvironment(deployment)).toBeUndefined()
  })
})

describe('v0.4.1 OneBot (QQ / WeChat / WeCom) inbound health check', () => {
  it('flags stalled inbound delivery (outbound ok, inbound stale) via assessOneBotInbound, probeSource, and self-inspect', async () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z')
    const staleGroup = '2026-11-24T08:00:00Z'
    const stalePrivate = '2026-11-17T08:00:00Z'
    const freshTime = '2026-12-01T11:30:00Z'

    // 1. 群与私聊均超过 24 小时无入站 -> stale
    expect(assessOneBotInbound(
      { privateMessages: true, eventEndpoint: 'ws://127.0.0.1:3001' },
      { lastIncomingAt: staleGroup, lastGroupAt: staleGroup, lastPrivateAt: stalePrivate },
      undefined,
      nowMs,
    )).toMatchObject({ state: 'stale', reason: 'inboundStale', lastIncomingAt: staleGroup, lastPrivateAt: stalePrivate })

    // 2. 群近期有入站但私聊长期停滞（模拟客户端私聊 Hook status=-1）-> stale (privateInboundStale)
    expect(assessOneBotInbound(
      { privateMessages: true, eventEndpoint: 'ws://127.0.0.1:3001' },
      { lastIncomingAt: freshTime, lastGroupAt: freshTime, lastPrivateAt: stalePrivate },
      undefined,
      nowMs,
    )).toMatchObject({ state: 'stale', reason: 'privateInboundStale', lastPrivateAt: stalePrivate })

    // 3. 均近期活跃 -> ok
    expect(assessOneBotInbound(
      { privateMessages: true, eventEndpoint: 'ws://127.0.0.1:3001' },
      { lastIncomingAt: freshTime, lastGroupAt: freshTime, lastPrivateAt: freshTime },
      undefined,
      nowMs,
    )).toMatchObject({ state: 'ok', lastIncomingAt: freshTime })

    // 4. 开启私聊但未配正向 WebSocket -> missing
    expect(assessOneBotInbound(
      { privateMessages: true, eventEndpoint: '' },
      { startedAt: freshTime },
      undefined,
      nowMs,
    )).toMatchObject({ state: 'missing', reason: 'privateEventEndpointUnset' })

    // 5. 端到端 probeSource(instance, { store }) + self-inspect 联动校验
    const dir = makeTemp('onebot-inbound-')
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    store.set(KV.qq.inbound('qq'), {
      startedAt: '2026-11-10T00:00:00Z',
      lastIncomingAt: staleGroup,
      lastGroupAt: staleGroup,
      lastPrivateAt: stalePrivate,
    })

    const server = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/get_login_info') {
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10001, nickname: 'Bot' } }))
        return
      }
      if (req.url === '/get_status') {
        res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }))
        return
      }
      res.writeHead(404); res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test address')
    try {
      const qqInstance: SourceInstance = {
        id: 'qq',
        kind: 'qq',
        enabled: true,
        config: { endpoint: `http://127.0.0.1:${address.port}`, token: 'secret-tok', privateMessages: true, eventEndpoint: 'ws://127.0.0.1:3001' },
      }
      const probed = await probeSource(qqInstance, { store, nowMs })
      expect(probed.checks).toEqual([
        { name: 'onebot', state: 'ok' },
        {
          name: 'inbound',
          state: 'stale',
          lastIncomingAt: staleGroup,
          lastGroupAt: staleGroup,
          lastPrivateAt: stalePrivate,
          reason: 'inboundStale',
        },
      ])
      expect(JSON.stringify(probed)).not.toContain('secret-tok')

      // self-inspect 对“网关显示 ready 但入站已停滞”的 QQ 来源给出明确 gap
      const settings = SettingsSchema.parse({
        sources: { qq: { enabled: true, config: qqInstance.config } },
      })
      const inspected = inspect(
        settings,
        { instances: () => [{ ...qqInstance, installed: true }] },
        { qq: { state: 'ready', detail: '0 group message(s) checked' } },
        store,
      )
      expect(inspected.gaps.some(g => g.code === 'onebotInboundStale' && g.detail.includes(staleGroup))).toBe(true)
    } finally {
      server.close()
      await once(server, 'close')
      store.close()
    }
  })

  it('reports inbound failed when OneBot /get_status explicitly reports online: false', async () => {
    const dir = makeTemp('onebot-offline-')
    const store = new Store(join(dir, 'orchestrator.sqlite'))
    const server = createHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/get_login_info') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 10002 } }))
      else if (req.url === '/get_status') res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: false, good: false } }))
      else res.end('{}')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Missing test address')
    try {
      const probed = await probeSource(
        { id: 'qq', kind: 'qq', enabled: true, config: { endpoint: `http://127.0.0.1:${address.port}`, privateMessages: false } },
        { store },
      )
      expect(probed.checks).toEqual([
        { name: 'onebot', state: 'ok' },
        expect.objectContaining({ name: 'inbound', state: 'failed', reason: 'gatewayOffline' }),
      ])
    } finally {
      server.close()
      await once(server, 'close')
      store.close()
    }
  })
})

describe('v0.4.1 Feishu not_configured / missing appId & appSecret diagnosis', () => {
  it('maps structured lark-cli not_configured JSON (on exit 1 or exit 0) to feishuNotConfigured and marks app step needs_input', async () => {
    const dir = makeTemp('feishu-unconfigured-')
    mkdirSync(join(dir, 'bin'), { recursive: true })
    nodeBin(join(dir, 'bin', 'lark-cli'), 'process.exit(0)')

    const unconfiguredJson = JSON.stringify({
      ok: false,
      error: {
        type: 'config',
        subtype: 'not_configured',
        message: 'context detected but lark-cli is not bound to it',
        hint: 'read `lark-cli config bind --help`',
      },
    })

    // 1. 辅助函数直接识别结构化 JSON，但不误伤纯文本 "not configured"
    expect(classifyFeishuAuthFailure(unconfiguredJson)?.code).toBe('feishuNotConfigured')
    expect(classifyFeishuAuthFailure('not configured')).toBeUndefined()

    // 2. lark-cli 以非零退出并输出 JSON
    const failProbe: Probe = async () => { throw new Error(unconfiguredJson) }
    await expect(resolveFeishuBot(machineIn(dir), { cli: 'lark-cli' }, failProbe, join(dir, 'bin')))
      .rejects.toMatchObject({ place: 'feishu', code: 'feishuNotConfigured' })

    // 3. lark-cli 以零退出但返回 ok: false + not_configured
    const zeroExitProbe: Probe = async () => unconfiguredJson
    await expect(resolveFeishuBot(machineIn(dir), { cli: 'lark-cli' }, zeroExitProbe, join(dir, 'bin')))
      .rejects.toMatchObject({ place: 'feishu', code: 'feishuNotConfigured' })

    // 4. 向导步骤状态将 app（appId / appSecret）单独标为 needs_input，而 cli 已填入则标为 configured
    const feishuInstance: SourceInstance = { id: 'feishu', kind: 'feishu', enabled: true, config: { cli: 'lark-cli' } }
    const problem = classifyFeishuAuthFailure(unconfiguredJson)!.problem
    expect(setupStepStatus(feishuInstance, 'app', { feishuProblem: problem })).toBe('needs_input')
    expect(setupStepStatus(feishuInstance, 'cli', { feishuProblem: problem })).toBe('configured')
    expect(setupStepStatus(feishuInstance, 'app', {
      deployment: { ...machineIn(dir), repository: 'acme/widgets', github: { cli: 'gh', login: 'bot', noreply: '1+bot@users.noreply.github.com' }, feishu: { cli: 'lark-cli', appId: 'cli_1', brand: 'feishu', botId: 'ou_1', name: 'Bot' } },
    })).toBe('verified')
  })
})
