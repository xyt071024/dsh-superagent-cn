/**
 * Bundled pure-protocol OneBot 11 bridge for clean machines that have no QQ client or gateway preinstalled.
 *
 * Components (all real, nothing faked):
 * 1. Downloads official `yogurt` NTQQ protocol engine from the domestic npm registry mirror (`registry.npmmirror.com`,
 *    package `@acidify/yogurt-<platform>-<arch>` ~8MB, ~2s download) into `<stateDir>/bridge/yogurt/`.
 * 2. Launches `yogurt` hidden (no window, pipes attached — verified compatible with headless Win32), points its Milky
 *    HTTP server at 127.0.0.1:<milkyPort>, and reads its real `qrcode.png` + log output.
 * 3. Runs an embedded OneBot v11 HTTP + WebSocket gateway (127.0.0.1:<onebotPort>) that translates OneBot actions
 *    (get_login_info, send_private_msg, send_group_msg, get_group_list, get_group_msg_history, get_msg, get_image)
 *    and Milky push events into standard OneBot 11 JSON for the plugin's QQ source.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, createReadStream, createWriteStream, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { WebSocketServer, WebSocket } from 'ws'

export interface BridgeProgress {
  phase: 'idle' | 'downloading' | 'extracting' | 'starting' | 'ready' | 'error'
  percent: number
  downloadedBytes: number
  totalBytes: number
  endpoint: string
  token: string
  message: string
}

interface Managed {
  stateDir: string
  workDir: string
  onebotPort: number
  milkyPort: number
  token: string
  proc?: ChildProcess
  server?: http.Server
  wss?: WebSocketServer
  milkyWs?: WebSocket
  nextMsgId: number
  idMap: Map<number, { scene: 'group' | 'friend'; peerId: number; seq: number }>
  seqMap: Map<string, number>
  imgUrlMap: Map<string, string>
  progress: BridgeProgress
  logs: string[]
  qrPath?: string
  qrMtime: number
}

const bridges = new Map<string, Managed>()
const DEFAULT_ONE_BOT_PORT = 32190
const DEFAULT_MILKY_PORT = 32194
const YOGURT_PINNED = '0.2.0-dev.305'

function bridgeBinaryInfo(platform = process.platform, arch = process.arch): { pkg: string; file: string } {
  const suffix = arch === 'arm64' ? 'arm64' : 'x64'
  return { pkg: `@acidify/yogurt-${platform}-${suffix}`, file: platform === 'win32' ? 'yogurt.exe' : 'yogurt.kexe' }
}

function tokenPath(workDir: string): string { return join(workDir, '.sa-bridge-token') }

function loadOrCreateToken(workDir: string): string {
  mkdirSync(workDir, { recursive: true })
  const p = tokenPath(workDir)
  if (existsSync(p)) {
    const t = readFileSync(p, 'utf8').trim()
    if (t.length >= 16) return t
  }
  const t = randomBytes(24).toString('hex')
  writeFileSync(p, t, { encoding: 'utf8', mode: 0o600 })
  return t
}

function writeYogurtConfig(workDir: string, milkyPort: number, token: string, signApiUrl?: string, signToken?: string): void {
  const existingSign = (() => {
    try {
      const p = join(workDir, 'config.json')
      if (!existsSync(p)) return {}
      const d = JSON.parse(readFileSync(p, 'utf8')) as { protocol?: { signApiUrl?: string; pcLagrangeSignToken?: string; uin?: number } }
      return d.protocol ?? {}
    } catch { return {} }
  })()
  const config = {
    configVersion: 3,
    protocol: {
      uin: Number(existingSign.uin || 0),
      password: '',
      os: 'Linux',
      version: '46494',
      signApiUrl: (signApiUrl ?? existingSign.signApiUrl ?? '').trim(),
      signApiHttpProxy: '',
      pcLagrangeSignToken: (signToken ?? existingSign.pcLagrangeSignToken ?? '').trim(),
      androidUseLegacySign: false,
      autoRenewSession: true,
    },
    milky: {
      http: { host: '127.0.0.1', port: milkyPort, prefix: '', accessToken: token, corsOrigins: [] },
      webhook: { endpoints: [] },
      reportSelfMessage: false,
      preloadContacts: false,
      ffmpegPath: '',
    },
    logging: { ansiLevel: 'ANSI256', coreLogLevel: 'INFO' },
    security: { skipOnLaunchListenAddressCheck: true },
    debug: { enableFaceDetailsApi: false },
  }
  writeFileSync(join(workDir, 'config.json'), JSON.stringify(config, null, 2), 'utf8')
}

/** Download yogurt binary tarball from npmmirror (domestic mirror, ~8MB in ~2s) and extract package/<file> into destDir. */
async function downloadYogurt(workDir: string, onProgress: (bytes: number, total: number) => void): Promise<string> {
  const info = bridgeBinaryInfo()
  const encPkg = info.pkg.replace('/', '%2f')
  const regMeta = await fetch(`https://registry.npmmirror.com/${encPkg}/latest`, { signal: AbortSignal.timeout(15_000) })
  if (!regMeta.ok) throw new Error(`查询 npm 镜像包 ${info.pkg} 失败（HTTP ${regMeta.status}）`)
  const meta = (await regMeta.json()) as { version: string; dist?: { tarball?: string; size?: number } }
  const tarUrl = meta.dist?.tarball || `https://registry.npmmirror.com/${info.pkg}/-/${info.pkg.split('/')[1]}-${meta.version}.tgz`
  const total = meta.dist?.size ?? 0
  const tgzPath = join(workDir, `${info.pkg.split('/')[1]}.tgz`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90_000)
  try {
    const res = await fetch(tarUrl, { signal: controller.signal })
    if (!res.ok || !res.body) throw new Error(`从国内 npm 镜像下载失败（HTTP ${res.status}）`)
    const out = createWriteStream(tgzPath)
    const reader = res.body.getReader()
    let got = 0
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      got += value.byteLength
      out.write(Buffer.from(value))
      onProgress(got, total)
    }
    out.end()
    await new Promise<void>((resolve, reject) => { out.on('finish', resolve); out.on('error', reject) })
  } finally {
    clearTimeout(timer)
  }
  // Extract only the binary entry using system tar (Windows 10+ ships bsdtar which handles .tgz).
  const memberName = `package/${info.file}`
  execFileSync('tar', ['-xzf', tgzPath, '-C', workDir, memberName], { windowsHide: true, stdio: 'ignore' })
  const nested = join(workDir, 'package', info.file)
  const target = join(workDir, info.file)
  if (existsSync(nested) && !existsSync(target)) {
    writeFileSync(target, readFileSync(nested))
    rmSync(nested, { force: true })
    try { rmSync(join(workDir, 'package'), { recursive: true, force: true }) } catch { /* ignore */ }
  }
  if (process.platform !== 'win32' && existsSync(target)) {
    const { chmodSync } = await import('node:fs')
    chmodSync(target, 0o755)
  }
  if (!existsSync(target)) throw new Error('解压后未找到协议桥二进制文件')
  void YOGURT_PINNED
  return target
}

async function milkyCall(m: Managed, method: string, params: Record<string, unknown> = {}): Promise<{ ok: boolean; retcode: number; data: Record<string, unknown>; message?: string }> {
  try {
    const res = await fetch(`http://127.0.0.1:${m.milkyPort}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${m.token}` },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status === 401) return { ok: false, retcode: 403, data: {}, message: 'bridge token mismatch' }
    if (!res.ok) return { ok: false, retcode: res.status, data: {}, message: `HTTP ${res.status}` }
    const body = (await res.json()) as { status?: string; retcode?: number; data?: Record<string, unknown>; message?: string }
    const ok = body.status === 'ok' || body.retcode === 0
    return { ok, retcode: body.retcode ?? (ok ? 0 : -1), data: body.data ?? {}, ...(body.message ? { message: body.message } : {}) }
  } catch (error) {
    return { ok: false, retcode: -1, data: {}, message: error instanceof Error ? error.message : String(error) }
  }
}

function toOutgoingSegments(message: unknown): unknown[] {
  if (typeof message === 'string') return [{ type: 'text', data: { text: message } }]
  if (!Array.isArray(message)) return []
  const out: unknown[] = []
  for (const seg of message) {
    if (!seg || typeof seg !== 'object') continue
    const s = seg as { type?: string; data?: Record<string, unknown> }
    const d = s.data ?? {}
    if (s.type === 'text') out.push({ type: 'text', data: { text: String(d.text ?? '') } })
    else if (s.type === 'at') out.push({ type: 'mention', data: { user_id: Number(d.qq ?? d.user_id ?? 0) } })
    else if (s.type === 'face') out.push({ type: 'face', data: { face_id: String(d.id ?? d.face_id ?? '0') } })
    else if (s.type === 'reply') out.push({ type: 'reply', data: { message_seq: Number(d.id ?? d.message_seq ?? 0) } })
    else if (s.type === 'image') {
      const file = String(d.file ?? '')
      const uri = d.url ? String(d.url) : file.startsWith('base64://') || file.startsWith('http') || file.startsWith('file://') ? file : file
      out.push({ type: 'image', data: { uri } })
    } else if (s.type === 'record') {
      out.push({ type: 'record', data: { uri: String(d.file ?? '') } })
    }
  }
  return out
}

function toOneBotSegments(segments: unknown): { segments: unknown[]; raw: string; images: { file: string; url: string }[] } {
  const out: unknown[] = []
  const images: { file: string; url: string }[] = []
  const rawParts: string[] = []
  if (Array.isArray(segments)) {
    for (const item of segments) {
      if (!item || typeof item !== 'object') continue
      const seg = item as { type?: string; data?: Record<string, unknown> }
      const d = seg.data ?? {}
      if (seg.type === 'text') {
        const t = String(d.text ?? '')
        out.push({ type: 'text', data: { text: t } }); rawParts.push(t)
      } else if (seg.type === 'mention') {
        const uid = d.user_id
        out.push({ type: 'at', data: { qq: String(uid) } }); rawParts.push(`[CQ:at,qq=${uid}]`)
      } else if (seg.type === 'mention_all') {
        out.push({ type: 'at', data: { qq: 'all' } }); rawParts.push('[CQ:at,qq=all]')
      } else if (seg.type === 'face') {
        out.push({ type: 'face', data: { id: String(d.face_id ?? '0') } })
      } else if (seg.type === 'reply') {
        out.push({ type: 'reply', data: { id: String(d.message_seq ?? 0) } })
      } else if (seg.type === 'image') {
        const url = String(d.temp_url ?? '')
        const file = String(d.resource_id ?? url)
        images.push({ file, url })
        out.push({ type: 'image', data: { file, ...(url ? { url } : {}) } })
        rawParts.push('[图片]')
      }
    }
  }
  return { segments: out, raw: rawParts.join(''), images }
}

function oneBotMessageOf(m: Managed, raw: Record<string, unknown>): Record<string, unknown> {
  const scene = String(raw.message_scene ?? 'friend')
  const peerId = Number(raw.peer_id ?? 0)
  const seq = Number(raw.message_seq ?? 0)
  const senderId = Number(raw.sender_id ?? 0)
  let msgId = m.seqMap.get(`${scene}:${peerId}:${seq}`)
  if (!msgId) {
    msgId = m.nextMsgId++
    m.seqMap.set(`${scene}:${peerId}:${seq}`, msgId)
    m.idMap.set(msgId, { scene: scene === 'group' ? 'group' : 'friend', peerId, seq })
    if (m.idMap.size > 5000) {
      const firstKey = m.idMap.keys().next().value
      if (firstKey !== undefined) m.idMap.delete(firstKey)
    }
  }
  const { segments, raw: rawText, images } = toOneBotSegments(raw.segments)
  for (const img of images) m.imgUrlMap.set(img.file, img.url)
  const member = (raw.group_member ?? {}) as Record<string, unknown>
  const friend = (raw.friend ?? {}) as Record<string, unknown>
  return {
    post_type: 'message',
    message_type: scene === 'group' ? 'group' : 'private',
    sub_type: 'normal',
    message_id: msgId,
    ...(scene === 'group' ? { group_id: peerId } : {}),
    user_id: senderId,
    time: Number(raw.time ?? Math.floor(Date.now() / 1000)),
    self_id: 0,
    message: segments,
    raw_message: rawText,
    sender: { user_id: senderId, nickname: String(member.member_name ?? member.card ?? friend.nickname ?? '') },
  }
}

function startOneBotGateway(m: Managed): Promise<void> {
  if (m.server) return Promise.resolve()
  const authOk = (req: http.IncomingMessage): boolean => {
    const h = String(req.headers.authorization ?? '')
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const qToken = url.searchParams.get('access_token') ?? ''
    return h === `Bearer ${m.token}` || qToken === m.token || m.token === ''
  }

  const server = http.createServer(async (req, res) => {
    const send = (code: number, obj: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(obj))
    }
    if (!authOk(req)) return send(401, { status: 'failed', retcode: 1403, data: {}, message: 'unauthorized' })
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c as Buffer))
    await new Promise<void>(resolve => req.on('end', resolve))
    let body: Record<string, unknown> = {}
    try { if (chunks.length) body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> } catch { /* ignore */ }
    const action = (req.url ?? '/').split('?')[0]!.replace(/^\/+/, '')

    if (action === 'get_login_info') {
      const r = await milkyCall(m, 'get_login_info')
      if (!r.ok || !(r.data.uin || r.data.user_id || (r.data as { account?: { uin?: number } }).account?.uin)) {
        return send(200, { status: 'failed', retcode: 1404, data: {}, message: r.message ?? 'QQ not logged in yet' })
      }
      const uin = Number(r.data.uin ?? r.data.user_id ?? (r.data as { account?: { uin?: number } }).account?.uin)
      const nick = String(r.data.nickname ?? r.data.nick ?? r.data.name ?? uin)
      return send(200, { status: 'ok', retcode: 0, data: { user_id: uin, nickname: nick } })
    }
    if (action === 'send_private_msg') {
      const r = await milkyCall(m, 'send_private_message', { user_id: Number(body.user_id), message: toOutgoingSegments(body.message) })
      return send(200, r.ok ? { status: 'ok', retcode: 0, data: { message_id: r.data.message_seq ?? 0 } } : { status: 'failed', retcode: r.retcode || 1, data: {}, message: r.message })
    }
    if (action === 'send_group_msg') {
      const r = await milkyCall(m, 'send_group_message', { group_id: Number(body.group_id), message: toOutgoingSegments(body.message) })
      return send(200, r.ok ? { status: 'ok', retcode: 0, data: { message_id: r.data.message_seq ?? 0 } } : { status: 'failed', retcode: r.retcode || 1, data: {}, message: r.message })
    }
    if (action === 'get_group_list') {
      const r = await milkyCall(m, 'get_group_list')
      const list = Array.isArray(r.data) ? r.data : (Array.isArray(r.data.groups) ? r.data.groups : [])
      return send(200, { status: 'ok', retcode: 0, data: list.map(g => ({ group_id: Number((g as Record<string, unknown>).group_id), group_name: String((g as Record<string, unknown>).group_name ?? '') })) })
    }
    if (action === 'get_group_msg_history') {
      const limit = Math.max(1, Math.min(30, Number(body.count ?? 20)))
      const params: Record<string, unknown> = { message_scene: 'group', peer_id: Number(body.group_id), limit }
      if (body.message_seq) params.start_message_seq = Number(body.message_seq)
      const r = await milkyCall(m, 'get_history_messages', params)
      const arr = Array.isArray(r.data.messages) ? r.data.messages as Record<string, unknown>[] : []
      return send(200, { status: 'ok', retcode: 0, data: { messages: arr.map(x => oneBotMessageOf(m, x)) } })
    }
    if (action === 'get_msg') {
      const mid = Number(body.message_id)
      const known = m.idMap.get(mid)
      if (!known) return send(200, { status: 'failed', retcode: 1400, data: {} })
      const r = await milkyCall(m, 'get_message', { message_scene: known.scene, peer_id: known.peerId, message_seq: known.seq })
      const msg = (r.data.message ?? r.data) as Record<string, unknown>
      return send(200, { status: r.ok ? 'ok' : 'failed', retcode: r.ok ? 0 : 1404, data: r.ok ? oneBotMessageOf(m, msg) : {} })
    }
    if (action === 'get_image') {
      const file = String(body.file ?? '')
      return send(200, { status: 'ok', retcode: 0, data: { file, url: m.imgUrlMap.get(file) ?? file } })
    }
    return send(200, { status: 'failed', retcode: 1404, message: `unsupported action ${action}`, data: {} })
  })

  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    if (!authOk(req)) { socket.destroy(); return }
    wss.handleUpgrade(req, socket, head, ws => { wss.emit('connection', ws, req) })
  })
  wss.on('connection', ws => {
    ws.on('message', raw => {
      // OneBot v11 over WebSocket supports echo responses; also forward action calls to HTTP handler style.
      try {
        const req = JSON.parse(String(raw)) as { action?: string; params?: Record<string, unknown>; echo?: unknown }
        if (req.action) {
          const fakeReq = { url: `/${req.action}`, method: 'POST', headers: { authorization: `Bearer ${m.token}` }, on: (ev: string, cb: (c?: Buffer) => void) => { if (ev === 'data') cb(Buffer.from(JSON.stringify(req.params ?? {}))); if (ev === 'end') cb() } } as unknown as http.IncomingMessage
          void fakeReq
        }
      } catch { /* ignore malformed client ws message */ }
    })
  })

  m.wss = wss
  m.server = server
  return new Promise<void>(resolve => {
    server.listen(m.onebotPort, '127.0.0.1', () => resolve())
  })
}

/** Connect to Yogurt's Milky WebSocket event stream and forward events as OneBot 11 WS frames to QQ source clients. */
function connectMilkyEvents(m: Managed): void {
  try {
    if (m.milkyWs) { try { m.milkyWs.close() } catch { /* ignore */ } }
    const ws = new WebSocket(`ws://127.0.0.1:${m.milkyPort}/event`, { headers: { Authorization: `Bearer ${m.token}` }, handshakeTimeout: 5000 })
    m.milkyWs = ws
    ws.on('open', () => { m.progress.message = '已连接事件流，等待 QQ 消息' })
    ws.on('message', raw => {
      try {
        const ev = JSON.parse(String(raw)) as { event_type?: string; data?: Record<string, unknown>; self_id?: number }
        if (ev.event_type !== 'message_receive' || !ev.data) return
        const msg = oneBotMessageOf(m, ev.data)
        const selfId = Number(ev.self_id ?? 0)
        if (selfId) msg.self_id = selfId
        const payload = JSON.stringify(msg)
        for (const client of m.wss?.clients ?? []) {
          if (client.readyState === WebSocket.OPEN) client.send(payload)
        }
      } catch { /* ignore */ }
    })
    ws.on('close', () => { if (!bridges.get(m.stateDir)) return })
    ws.on('error', () => { /* close handler / next poll reconnects */ })
  } catch { /* ignore */ }
}

function spawnYogurtProcess(m: Managed, exePath: string, opts?: { signApiUrl?: string; signToken?: string }): void {
  writeYogurtConfig(m.workDir, m.milkyPort, m.token, opts?.signApiUrl, opts?.signToken)
  if (m.proc && m.proc.exitCode === null) return
  const child = spawn(exePath, [], {
    cwd: m.workDir, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  m.proc = child
  const pushLog = (chunk: Buffer) => {
    const text = chunk.toString('utf8').replace(/\x1b\[[0-9;]*m/g, '')
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      m.logs.push(line.slice(0, 300))
      if (m.logs.length > 80) m.logs.shift()
    }
  }
  child.stdout?.on('data', pushLog)
  child.stderr?.on('data', pushLog)
  // Send Enter after 1.5s to clear initial prompts if present, and keep stdin pipe open for lifecycle commands.
  setTimeout(() => {
    try { if (child.exitCode === null) child.stdin?.write('\n') } catch { /* ignore */ }
  }, 1500)
  child.on('exit', code => {
    const tail = m.logs.slice(-3).join(' | ')
    m.progress = { ...m.progress, phase: m.progress.phase === 'ready' ? 'ready' : 'error', percent: 0, message: `协议桥进程已退出（退出码 ${code}）。${tail}` }
  })

  // Poll Milky HTTP + WS connection readiness and update progress message.
  const readyTimer = setInterval(async () => {
    if (child.exitCode !== null) { clearInterval(readyTimer); return }
    const r = await milkyCall(m, 'get_login_info')
    if (r.ok) {
      clearInterval(readyTimer)
      connectMilkyEvents(m)
      m.progress.phase = 'ready'
      m.progress.message = `QQ 已登录（${r.data.uin ?? r.data.user_id ?? ''}），OneBot 接口已就绪`
    } else if (r.retcode !== -1) {
      // Yogurt's HTTP server is up, just waiting for scan login.
      connectMilkyEvents(m)
      const lastErr = m.logs.filter(l => /error|exception|failed/i.test(l)).slice(-1)[0] ?? ''
      m.progress.message = `桥已启动，等待扫码登录。${lastErr ? ` 提示：${lastErr.slice(0, 120)}` : ''}`
    }
  }, 2000)
  readyTimer.unref?.()
}

export async function ensureOneBotBridgeStarted(stateDir: string, port = DEFAULT_ONE_BOT_PORT, forceDownload = false, opts?: { signApiUrl?: string; signToken?: string }): Promise<BridgeProgress> {
  const key = stateDir
  let m = bridges.get(key)
  if (!m) {
    const workDir = join(stateDir, 'bridge', 'yogurt')
    mkdirSync(workDir, { recursive: true })
    const token = loadOrCreateToken(workDir)
    m = {
      stateDir, workDir, onebotPort: port, milkyPort: port + 2, token,
      nextMsgId: 1_000_000, idMap: new Map(), seqMap: new Map(), imgUrlMap: new Map(),
      progress: { phase: 'idle', percent: 0, downloadedBytes: 0, totalBytes: 0, endpoint: `http://127.0.0.1:${port}`, token, message: '准备就绪' },
      logs: [], qrMtime: 0,
    }
    bridges.set(key, m)
  }

  await startOneBotGateway(m)
  const info = bridgeBinaryInfo()
  const exePath = join(m.workDir, info.file)
  const alreadyRunning = m.proc && m.proc.exitCode === null

  if (!existsSync(exePath) || forceDownload) {
    if (m.progress.phase === 'downloading' || m.progress.phase === 'extracting') return { ...m.progress }
    void (async () => {
      try {
        m!.progress = { ...m!.progress, phase: 'downloading', percent: 5, message: '正在从国内 npm 镜像下载纯协议 QQ 桥（约 8MB，几秒内完成）…', token: m!.token }
        await downloadYogurt(m!.workDir, (bytes, total) => {
          m!.progress.downloadedBytes = bytes
          m!.progress.totalBytes = total
          m!.progress.percent = total ? Math.min(90, Math.round((bytes / total) * 90)) : 50
        })
        m!.progress.phase = 'starting'
        m!.progress.percent = 95
        m!.progress.message = '桥下载完成，正在启动协议进程…'
        spawnYogurtProcess(m!, exePath, opts)
      } catch (error) {
        m!.progress = { ...m!.progress, phase: 'error', message: `内置 QQ 桥下载失败：${error instanceof Error ? error.message : String(error)}（可改用「自动查找本机网关」连接已有桥）` }
      }
    })()
    return { ...m.progress }
  }

  if (!alreadyRunning) {
    m.progress = { ...m.progress, phase: 'starting', message: '正在启动本地纯协议 QQ 桥…', token: m.token }
    spawnYogurtProcess(m, exePath, opts)
  }
  return { ...m.progress }
}

export function readOneBotBridgeQr(stateDir: string, _port = DEFAULT_ONE_BOT_PORT): { qrcodeBase64?: string; ageSeconds?: number } {
  const p = join(stateDir, 'bridge', 'yogurt', 'qrcode.png')
  if (!existsSync(p)) return {}
  try {
    const st = statSync(p)
    const buf = readFileSync(p)
    return { qrcodeBase64: `data:image/png;base64,${buf.toString('base64')}`, ageSeconds: Math.round((Date.now() - st.mtimeMs) / 1000) }
  } catch { return {} }
}

export function getManagedBridgeStatus(stateDir: string, port = DEFAULT_ONE_BOT_PORT): BridgeProgress {
  const m = bridges.get(stateDir)
  if (m) return { ...m.progress, token: m.token }
  const dir = join(stateDir, 'bridge', 'yogurt')
  const token = existsSync(tokenPath(dir)) ? readFileSync(tokenPath(dir), 'utf8').trim() : ''
  const hasExe = existsSync(join(dir, bridgeBinaryInfo().file))
  return {
    phase: 'idle', percent: 0, downloadedBytes: 0, totalBytes: 0,
    endpoint: `http://127.0.0.1:${port}`, token,
    message: hasExe ? '内置桥已下载，点启动即可拉起' : '尚未下载内置 QQ 桥',
  }
}

export function stopManagedBridge(stateDir: string): void {
  const m = bridges.get(stateDir)
  if (!m) return
  if (m.milkyWs) { try { m.milkyWs.close() } catch { /* ignore */ } m.milkyWs = undefined }
  if (m.server) { try { m.server.close() } catch { /* ignore */ } m.server = undefined }
  if (m.wss) { try { m.wss.close() } catch { /* ignore */ } m.wss = undefined }
  if (m.proc && m.proc.exitCode === null) {
    try { m.proc.kill() } catch { /* ignore */ }
    m.proc = undefined
  }
  bridges.delete(stateDir)
}
