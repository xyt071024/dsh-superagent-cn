/**
 * In-memory session state for interactive panel login flows (GitHub Device Flow and OneBot QR polling).
 * Tokens are stored only through the caller's save callback and are never returned by status endpoints.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Store } from './store.ts'
import type { Settings } from '../policy.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import {
  listTokenRepositories, pollGitHubDeviceFlow, persistTokenToGh, startGitHubDeviceFlow,
  checkOneBotLogin, fetchBridgeQr, probeOneBotWebSocket, discoverOneBotBridges,
} from './integrations.ts'
import { resolveTokenDeployment, type Machine } from '../deployment.ts'
import { resolveGhPath } from './panel-connect-helpers.ts'
import { ensureOneBotBridgeStarted, readOneBotBridgeQr, getManagedBridgeStatus } from './onebot-bridge.ts'
import { setupFeishuBotAuto } from './feishu-connect.ts'

export interface DeviceSession {
  id: string
  device_code: string
  user_code: string
  verification_uri: string
  expiresAt: number
  interval: number
  startedAt: number
  status: 'pending' | 'ok' | 'expired' | 'denied' | 'error'
  login?: string
  repositories?: { full_name: string; private: boolean }[]
  error?: string
}

/** Drives GitHub Device Flow and OneBot QR login sessions from the management panel. */
export class PanelConnect {
  private readonly githubSessions = new Map<string, DeviceSession>()
  constructor(
    private readonly host: {
      context: Context
      store: Store
      sources: SourceRegistry
      machine: Machine
      reloadSetup(): Promise<boolean>
      saveSource(id: string, value: { enabled: boolean; config: Record<string, unknown> }): Promise<void>
    },
  ) {}

  /** Begin GitHub Device Flow (or store a pasted Personal Access Token immediately). */
  async githubStart(body?: { repository?: string; token?: string }): Promise<DeviceSession | { status: 'ok'; login: string }> {
    if (body?.token?.trim()) {
      const token = body.token.trim()
      const settings = this.host.store.settings()
      const repo = body.repository?.trim() || settings.sources.github?.config.repository as string || ''
      if (!repo) throw new Error('请先填写或选择要监听的仓库（owner/name）')
      const machine = this.host.machine
      const deployment = await resolveTokenDeployment(machine, repo, token)
      const current = settings.sources.github
      await this.host.saveSource('github', {
        enabled: true,
        config: { ...(current?.config ?? {}), repository: deployment.repository, cli: '', token },
      })
      return { status: 'ok', login: deployment.github.login }
    }
    const code = await startGitHubDeviceFlow()
    const session: DeviceSession = {
      id: `ghdev-${Date.now().toString(36)}`,
      device_code: code.device_code,
      user_code: code.user_code,
      verification_uri: code.verification_uri,
      expiresAt: Date.now() + code.expires_in * 1000,
      interval: Math.max(5, code.interval || 5),
      startedAt: Date.now(),
      status: 'pending',
    }
    this.githubSessions.set(session.id, session)
    return session
  }

  /** Poll a Device Flow session. On success, persist via gh CLI if available (and remember token for REST fallback). */
  async githubPoll(id: string, repository?: string): Promise<Omit<DeviceSession, 'device_code'>> {
    const session = this.githubSessions.get(id)
    if (!session) throw new Error('登录会话不存在或已过期，请重新点击「GitHub 授权登录」')
    const safe = () => {
      const { device_code: _omit, ...rest } = session
      void _omit
      return { ...rest }
    }
    if (session.status === 'ok') return safe()
    if (session.status !== 'pending') return safe()
    if (Date.now() > session.expiresAt) { session.status = 'expired'; return safe() }
    if (Date.now() - session.startedAt < session.interval * 1000) return safe()
    session.startedAt = Date.now()
    const result = await pollGitHubDeviceFlow(session.device_code)
    if (result.status === 'pending' || result.status === 'slow_down') {
      if (result.status === 'slow_down') session.interval += 5
      return safe()
    }
    if (result.status === 'expired') { session.status = 'expired'; return safe() }
    if (result.status !== 'ok' || !result.token) { session.status = 'denied'; return safe() }

    // Persist the token: try `gh` if installed, always store in token store for REST fallback.
    const { storeToken } = await import('./integrations.ts')
    let login = 'github-user'
    try {
      const probeUser = await fetch('https://api.github.com/user', { headers: { Authorization: `Bearer ${result.token}`, 'User-Agent': 'dsh-superagent' } }).then(r => r.json()) as { login?: string }
      if (probeUser.login) login = probeUser.login
    } catch { /* ignore */ }
    storeToken(this.host.machine.stateDir, login, result.token)

    // If `gh` exists, write the token into `gh` too so CLI-based flows work without further steps.
    try {
      const ghPath = await resolveGhPath()
      if (ghPath) await persistTokenToGh(ghPath, result.token)
    } catch { /* gh not installed: REST token mode handles it */ }

    const repo = repository?.trim() || (this.host.store.settings().sources.github?.config.repository as string | undefined) || ''
    session.login = login
    try { session.repositories = await listTokenRepositories(result.token) } catch { session.repositories = [] }

    // Save immediately: prefer token REST mode (`cli: ''`, `token` set) when gh is absent; when gh exists and saved token, `gh` works.
    const current = this.host.store.settings().sources.github
    await this.host.saveSource('github', {
      enabled: true,
      config: { ...(current?.config ?? {}), repository: repo || current?.config.repository || '', cli: '', token: result.token },
    }).catch(async err => {
      // If repository is not chosen yet, store just the token field so login isn't lost, and report saved token.
      if (!repo) {
        await this.host.saveSource('github', {
          enabled: false,
          config: { ...(current?.config ?? {}), token: result.token },
        }).catch(() => { /* ignore */ })
        session.repositories = session.repositories?.length ? session.repositories : []
        session.status = 'ok'
        return
      }
      session.status = 'error'
      session.error = err instanceof Error ? err.message : String(err)
      throw err
    })
    session.status = 'ok'
    return safe()
  }

  /** List repositories for the already-saved token (used for the repository dropdown). */
  async githubRepos(): Promise<{ full_name: string; private: boolean }[]> {
    const cfg = (this.host.store.settings().sources.github?.config ?? {}) as { token?: string }
    const { storedToken } = await import('./integrations.ts')
    const token = cfg.token || storedToken(this.host.machine.stateDir, 'github-user') || ''
    if (!token) return []
    return listTokenRepositories(token)
  }

  /** OneBot: scan common local ports for an existing bridge. */
  onebotDiscover() {
    return discoverOneBotBridges()
  }

  /** OneBot: fetch QR code from a bridge that has a public QR endpoint. */
  onebotQr(endpoint: string) {
    return fetchBridgeQr(endpoint)
  }

  /**
   * OneBot: poll login state for an endpoint; once logged in, auto-fill endpoint/token/eventEndpoint and save the source.
   */
  async onebotStatus(endpoint: string, token = '', kind = 'qq'): Promise<{ reachable: boolean; authFailed: boolean; loggedIn: boolean; userId?: string; saved: boolean; eventEndpoint?: string }> {
    const cleanEndpoint = endpoint.replace(/\/+$/, '')
    const st = await checkOneBotLogin(cleanEndpoint, token)
    let saved = false
    if (st.reachable && st.loggedIn) {
      let eventEndpoint = ((this.host.store.settings().sources[kind]?.config.eventEndpoint as string) || '').trim()
      if (!eventEndpoint) {
        const ws = await probeOneBotWebSocket(cleanEndpoint, token)
        if (ws) eventEndpoint = ws
      }
      const current = this.host.store.settings().sources[kind]
      await this.host.saveSource(kind, {
        enabled: true,
        config: { ...(current?.config ?? {}), endpoint: cleanEndpoint, token, ...(eventEndpoint ? { eventEndpoint } : {}) },
      }).then(() => { saved = true }).catch(() => { saved = false })
    }
    return { ...st, saved, ...(st.loggedIn ? { eventEndpoint: ((this.host.store.settings().sources[kind]?.config.eventEndpoint as string) || '') } : {}) }
  }

  /** Download + launch the bundled pure-protocol OneBot bridge (no QQ client needed), returning progress + token. */
  async onebotBridgeStart(forceDownload = false, kind = 'qq', opts?: { signApiUrl?: string; signToken?: string }) {
    const port = 32190
    const prog = await ensureOneBotBridgeStarted(this.host.machine.stateDir, port, forceDownload, opts)
    // Once logged in, auto-save into the requested source kind.
    return { ...prog, kind }
  }

  onebotBridgeStatus(kind = 'qq', autoSave = false) {
    const port = 32190
    const prog = getManagedBridgeStatus(this.host.machine.stateDir, port)
    const qr = readOneBotBridgeQr(this.host.machine.stateDir, port)
    return { ...prog, qr: qr.qrcodeBase64, qrAgeSeconds: qr.ageSeconds, kind, autoSave }
  }

  /** Poll bridge login status and auto-save on success (reuses onebotStatus with the bridge's token). */
  async onebotBridgePoll(kind = 'qq') {
    const port = 32190
    const prog = getManagedBridgeStatus(this.host.machine.stateDir, port)
    const qr = readOneBotBridgeQr(this.host.machine.stateDir, port)
    const st = await this.onebotStatus(prog.endpoint, prog.token, kind).catch(() => ({ reachable: false, authFailed: false, loggedIn: false, saved: false }))
    return { bridge: prog, ...st, qr: qr.qrcodeBase64, qrAgeSeconds: qr.ageSeconds }
  }

  /** Feishu: validate AppID + AppSecret in an isolated lark-cli home and auto-save `sources.feishu` (enabled, cli wrapper). */
  async feishuAutoSetup(body: { appId: string; appSecret: string; brand?: string }) {
    const result = await setupFeishuBotAuto(this.host.machine.stateDir, body.appId, body.appSecret, body.brand ?? 'feishu')
    if (!result.ok || !result.cli) return result
    const current = this.host.store.settings().sources.feishu
    await this.host.saveSource('feishu', {
      enabled: true,
      config: { ...(current?.config ?? {}), cli: result.cli },
    })
    return { ...result, saved: true }
  }
}
