/**
 * Direct-connection integrations that let a clean machine sign in and connect without preinstalled CLI tools:
 * GitHub Device Flow + token-only REST calls, and OneBot automatic discovery / QR bridge probing / WebSocket checks.
 */
import { execFile } from 'node:child_process'
import WebSocket from 'ws'

export const API_CLI = 'gh-api-token'
const tokenStore = new Map<string, string>()

export const ghTokenKey = (stateDir: string, login: string): string => `${stateDir}\0${login}`

export function storeToken(stateDir: string, login: string, token: string): void {
  tokenStore.set(ghTokenKey(stateDir, login), token)
}

export function storedToken(stateDir: string, login: string): string | undefined {
  return tokenStore.get(ghTokenKey(stateDir, login))
}

export function isTokenCli(cli: string): boolean {
  return cli === API_CLI
}

/** Minimal REST call against api.github.com with a bearer token. Throws with `.status` on non-2xx. */
export async function githubRest<T = unknown>(token: string, path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const res = await fetch(`https://api.github.com/${path.replace(/^\//, '')}`, {
    method: init?.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'dsh-superagent',
      ...(init?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let data: unknown
  try { data = JSON.parse(text) } catch { data = text }
  if (!res.ok) {
    const err = new Error(`GitHub HTTP ${res.status}: ${text.slice(0, 200)}`) as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return data as T
}

/** Run a `gh api`-shaped request over REST so `Commands` works on machines without `gh`. */
export async function runRestApi(token: string, args: readonly string[]): Promise<string> {
  // Strip the leading `api` subcommand and parse flags used by callers (`--jq`, `-f`, `-X`, `--paginate`, `--include`).
  const rest = args[0] === 'api' ? args.slice(1) : [...args]
  let method = 'GET'
  let path = ''
  const body: Record<string, string> = {}
  let paginate = false
  const jqArgs: string[] = []
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!
    if (a === '-X' || a === '--method') { method = rest[++i] ?? 'GET'; continue }
    if (a === '-f' || a === '--raw-field') {
      const kv = rest[++i] ?? ''
      const at = kv.indexOf('=')
      if (at > 0) body[kv.slice(0, at)] = kv.slice(at + 1)
      continue
    }
    if (a === '--paginate') { paginate = true; continue }
    if (a === '--slurp') continue
    if (a === '--jq') { jqArgs.push(rest[++i] ?? ''); continue }
    if (a === '-i' || a === '--include') continue
    if (!a.startsWith('-') && !path) path = a
  }
  const fetchOne = async (p: string): Promise<unknown> => githubRest(token, p, { method, ...(Object.keys(body).length ? { body } : {}) })
  let result: unknown
  if (paginate && method === 'GET') {
    const pages: unknown[] = []
    let page = 1
    while (page <= 10) {
      const sep = path.includes('?') ? '&' : '?'
      const data = await fetchOne(`${path}${sep}per_page=100&page=${page}`)
      if (!Array.isArray(data) || data.length === 0) break
      pages.push(...data)
      if (data.length < 100) break
      page++
    }
    result = pages
  } else result = await fetchOne(path)
  if (jqArgs[0]) result = applySimpleJq(result, jqArgs[0])
  return JSON.stringify(result)
}

/** Supports the small jq subset callers use (`{name: .full_name, push: .permissions.push}`, `.login`, `.full_name`). */
function applySimpleJq(value: unknown, expr: string): unknown {
  const pick = (v: unknown, path: string): unknown =>
    path.split('.').filter(Boolean).reduce<unknown>((acc, key) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[key] : undefined), v)
  const trimmed = expr.trim()
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const out: Record<string, unknown> = {}
    for (const part of trimmed.slice(1, -1).split(',')) {
      const at = part.indexOf(':')
      if (at <= 0) continue
      const key = part.slice(0, at).trim()
      const path = part.slice(at + 1).trim().replace(/^\./, '')
      out[key] = pick(value, path)
    }
    return out
  }
  return pick(value, trimmed.replace(/^\./, ''))
}

/** GitHub Device Flow: request a device + user code for the GitHub CLI public OAuth client id (or a custom one). */
export const DEFAULT_GH_CLIENT_ID = '178c6fc778ccc68e1d6a'
export interface DeviceCodeStart { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number }

export async function startGitHubDeviceFlow(clientId = DEFAULT_GH_CLIENT_ID): Promise<DeviceCodeStart> {
  const res = await fetch('https://github.com/login/device/code', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-superagent' },
    body: JSON.stringify({ client_id: clientId, scope: 'repo read:user' }),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) throw new Error(`GitHub device flow start failed (HTTP ${res.status})`)
  return (await res.json()) as DeviceCodeStart
}

export async function pollGitHubDeviceFlow(deviceCode: string, clientId = DEFAULT_GH_CLIENT_ID): Promise<{ status: 'pending' | 'slow_down' | 'expired' | 'denied' | 'ok'; token?: string }> {
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'dsh-superagent' },
    body: JSON.stringify({ client_id: clientId, device_code: deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    signal: AbortSignal.timeout(20_000),
  })
  const body = (await res.json()) as { access_token?: string; error?: string }
  if (body.access_token) return { status: 'ok', token: body.access_token }
  if (body.error === 'authorization_pending') return { status: 'pending' }
  if (body.error === 'slow_down') return { status: 'slow_down' }
  if (body.error === 'expired_token') return { status: 'expired' }
  return { status: 'denied' }
}

/** Persist a GitHub token into `gh`'s own hosts.yml via `gh auth login --with-token` when `gh` is installed (best effort). */
export function persistTokenToGh(ghBinary: string, token: string): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const child = execFile(ghBinary, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--with-token'], { timeout: 15_000 }, error => resolve(!error))
      child.stdin?.end(token + '\n')
    } catch { resolve(false) }
  })
}

export async function listTokenRepositories(token: string): Promise<{ full_name: string; private: boolean }[]> {
  const out: { full_name: string; private: boolean }[] = []
  for (let page = 1; page <= 3; page++) {
    const items = await githubRest<{ full_name?: string; private?: boolean }[]>(token, `user/repos?per_page=100&sort=updated&page=${page}`)
    for (const item of items) if (item.full_name) out.push({ full_name: item.full_name, private: !!item.private })
    if (items.length < 100) break
  }
  return out
}

export interface OneBotDiscovery { endpoint: string; eventEndpoint?: string; loggedIn: boolean; userId?: string; tokenRequired?: boolean }

async function probeOneEndpoint(endpoint: string, token = ''): Promise<{ ok: boolean; authFailed?: boolean; loggedIn?: boolean; userId?: string }> {
  try {
    const res = await fetch(`${endpoint}/get_login_info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: '{}',
      signal: AbortSignal.timeout(1500),
    })
    if (res.status === 401 || res.status === 403) return { ok: false, authFailed: true }
    if (!res.ok) return { ok: false }
    const body = (await res.json().catch(() => undefined)) as { status?: string; data?: { user_id?: number | string } } | undefined
    if (!body) return { ok: false }
    return { ok: true, loggedIn: !!(body.status === 'ok' || body.data?.user_id), ...(body.data?.user_id ? { userId: String(body.data.user_id) } : {}) }
  } catch { return { ok: false } }
}

/** Scan common local OneBot HTTP ports and return gateways that respond, logged in or not. */
export async function discoverOneBotBridges(ports: readonly number[] = [3000, 3001, 3002, 3003, 8080, 6099, 6199]): Promise<OneBotDiscovery[]> {
  const found: OneBotDiscovery[] = []
  await Promise.all(ports.map(async port => {
    const endpoint = `http://127.0.0.1:${port}`
    const info = await probeOneEndpoint(endpoint)
    if (info.ok && info.loggedIn) found.push({ endpoint, loggedIn: true, ...(info.userId ? { userId: info.userId } : {}) })
    else if (info.authFailed) found.push({ endpoint, loggedIn: false, tokenRequired: true })
  }))
  return found.sort((a, b) => Number(a.endpoint.split(':').pop()) - Number(b.endpoint.split(':').pop()))
}

/** Verify a specific endpoint/token, and check if the gateway reports an offline QQ (`get_login_info` without user_id). */
export async function checkOneBotLogin(endpoint: string, token = ''): Promise<{ reachable: boolean; authFailed: boolean; loggedIn: boolean; userId?: string }> {
  const info = await probeOneEndpoint(endpoint.replace(/\/+$/, ''), token)
  if (!info.ok) return { reachable: false, authFailed: !!info.authFailed, loggedIn: false }
  return { reachable: true, authFailed: false, loggedIn: !!info.loggedIn, ...(info.userId ? { userId: info.userId } : {}) }
}

/** Try `ws://host:port` against an HTTP OneBot endpoint to auto-fill `eventEndpoint` for private messages. */
export function probeOneBotWebSocket(httpEndpoint: string, token = ''): Promise<string | undefined> {
  let u: URL
  try { u = new URL(httpEndpoint) } catch { return Promise.resolve(undefined) }
  const scheme = u.protocol === 'https:' ? 'wss' : 'ws'
  const base = `${scheme}://${u.host}`
  const candidates = [base, `${base}/`, `${base}/event`]
  return (async () => {
    for (const url of candidates) {
      const ok = await new Promise<boolean>(resolve => {
        try {
          const ws = new WebSocket(url, { ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}), handshakeTimeout: 1500 })
          const timer = setTimeout(() => { try { ws.terminate() } catch { /* ignore */ } resolve(false) }, 1800)
          ws.once('open', () => { clearTimeout(timer); try { ws.close() } catch { /* ignore */ } resolve(true) })
          ws.once('error', () => { clearTimeout(timer); resolve(false) })
        } catch { resolve(false) }
      })
      if (ok) return base
    }
    return undefined
  })()
}

/**
 * Best-effort QR retrieval for bridges that expose a public HTTP QR endpoint (NapCat / Lagrange style).
 * Returns `supported: false` when the bridge has no public QR endpoint, so the panel never displays a fake code.
 */
export async function fetchBridgeQr(endpoint: string): Promise<{ supported: boolean; qrcodeBase64?: string; url?: string; message?: string }> {
  try {
    const u = new URL(endpoint)
    const base = `${u.protocol}//${u.host}`
    for (const path of ['/get_qrcode', '/api/qq/login/qrcode', '/qr', '/qrcode']) {
      try {
        const res = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(2500) })
        if (!res.ok) continue
        const type = res.headers.get('content-type') ?? ''
        if (type.includes('image')) {
          const buf = Buffer.from(await res.arrayBuffer())
          if (buf.length > 200 && buf.length < 2_000_000) {
            return { supported: true, qrcodeBase64: `data:${type.split(';')[0]};base64,${buf.toString('base64')}` }
          }
        } else if (type.includes('json')) {
          const body = (await res.json()) as Record<string, unknown>
          const raw = body.qrcode ?? body.url ?? body.qr
          if (typeof raw === 'string' && raw.startsWith('data:image')) return { supported: true, qrcodeBase64: raw }
          if (typeof raw === 'string' && raw.startsWith('https://')) return { supported: true, url: raw }
        }
      } catch { /* next path */ }
    }
    return { supported: false, message: 'bridge-has-no-public-qr-api' }
  } catch {
    return { supported: false, message: 'invalid-endpoint' }
  }
}

/** Verify a QQ Official Bot AppID/AppSecret by fetching an access token from Tencent. */
export async function verifyQqBotCredentials(appId: string, secret: string): Promise<void> {
  const res = await fetch('https://bots.qq.com/app/getAppAccessToken', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ appId: appId.trim(), clientSecret: secret.trim() }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; message?: string }
  if (!res.ok || !body.access_token) throw new Error(body.message || `HTTP ${res.status}`)
}
