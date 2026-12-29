/** Interactive connect panels: GitHub Device Flow + repo picker, OneBot discovery + QR login + auto-save, and live session models. */
import { useEffect, useState } from 'react'
import { usePanel } from './provider.tsx'
import { Hint, Section } from './widgets.tsx'
import { Button, Tag } from './controls.tsx'
import { useSettings } from './settings-kit.tsx'

interface DeviceSessionView {
  id?: string
  user_code?: string
  verification_uri?: string
  status: string
  login?: string
  error?: string
  repositories?: { full_name: string; private: boolean }[]
}

export function GithubConnectTools({ sourceId }: { sourceId: string }) {
  const { t, call } = usePanel()
  const { settings, reload } = useSettings()
  const [session, setSession] = useState<DeviceSessionView>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const [error, setError] = useState<string>()
  const [tokenInput, setTokenInput] = useState('')
  const [repoChoice, setRepoChoice] = useState('')
  const source = settings.sources.find(item => item.id === sourceId)
  const currentRepo = String(source?.value.config.repository ?? '')
  const repos = session?.repositories ?? []

  // Poll Device Flow while pending.
  useEffect(() => {
    if (!session || session.status !== 'pending' || !session.id) return
    let stop = false
    const timer = setInterval(async () => {
      try {
        const next = await call('POST connect/github/poll', { body: { id: session.id!, repository: repoChoice || currentRepo || undefined } }) as DeviceSessionView
        if (stop) return
        if (next.status === 'ok' && session.status !== 'ok') {
          setSession(next)
          setMessage(t('connectGhDone'))
          setTokenInput('')
          await reload()
          return
        }
        if (next.status !== 'pending' || (next.repositories?.length && !session.repositories?.length)) {
          setSession(next)
        }
      } catch { /* retry on next tick */ }
    }, 5000)
    return () => { stop = true; clearInterval(timer) }
  }, [session?.id, session?.status, repoChoice, currentRepo])

  const startDevice = async () => {
    setBusy(true); setError(undefined); setMessage(undefined)
    try {
      const started = await call('POST connect/github/start', { body: {} }) as DeviceSessionView
      setSession(started)
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const saveToken = async () => {
    setBusy(true); setError(undefined)
    try {
      const repo = repoChoice || currentRepo
      if (!repo) { setError('请先选择或填写仓库 owner/name 再保存令牌'); setBusy(false); return }
      const result = await call('POST connect/github/start', { body: { token: tokenInput.trim(), repository: repo } }) as DeviceSessionView
      setMessage(`已连接 GitHub @${result.login}（已保存，无需重启）`)
      setTokenInput('')
      await reload()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  const saveRepoChoice = async () => {
    if (!repoChoice || !source) return
    setBusy(true); setError(undefined)
    try {
      await call('PUT settings/:block', {
        block: 'source:' + sourceId,
        body: {
          value: { ...source.value, config: { ...source.value.config, repository: repoChoice, cli: '' } },
          revision: source.revision,
        },
      })
      setMessage(`已切换到仓库 ${repoChoice}（已保存，无需重启）`)
      await reload()
    } catch (err) { setError(err instanceof Error ? err.message : String(err)) }
    finally { setBusy(false) }
  }

  return <div className="dt-connect-tools" style={{ padding: '4px 0 8px' }}>
    <div className="dt-row-title" style={{ marginBottom: 6 }}>快速登录与连接（无需手敲命令，保存后不重启）</div>
    <div className="dt-row-buttons" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Button variant="primary" size="sm" disabled={busy} onClick={() => void startDevice()}>
        {session?.status === 'pending' ? '重新获取授权码' : 'GitHub 一键授权登录'}
      </Button>
      {source && <span className="dt-hint">当前仓库：{currentRepo || '未填写'}</span>}
    </div>
    {session && session.status === 'pending' && session.user_code && <div className="dt-hint" style={{ marginTop: 8 }}>
      <div>① 打开授权页：<a className="dt-field-link" href={session.verification_uri} target="_blank" rel="noreferrer noopener">{session.verification_uri}</a></div>
      <div>② 输入这串验证码：<strong className="dt-mono" style={{ fontSize: 18, letterSpacing: 1 }}>{session.user_code}</strong></div>
      <div>③ 点击 Authorize 授权后这里会自动完成（无需刷新或重启），正在等待…</div>
    </div>}
    {session && session.status === 'ok' && <div style={{ marginTop: 8 }}>
      <Tag tone="success">已授权 {session.login ?? ''}</Tag>
      {repos.length > 0 && <div className="dt-row-buttons" style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
        <select className="dt-input" value={repoChoice || currentRepo} onChange={event => setRepoChoice(event.target.value)}>
          {repos.map(r => <option key={r.full_name} value={r.full_name}>{r.full_name}{r.private ? ' (私有)' : ''}</option>)}
        </select>
        <Button variant="primary" size="sm" disabled={busy} onClick={() => void saveRepoChoice()}>保存该仓库</Button>
      </div>}
      {repos.length === 0 && <Hint>令牌已保存。可直接在下方「监听的仓库」填入 owner/name 后保存（无 gh 也能用）。</Hint>}
    </div>}
    {session && (session.status === 'expired' || session.status === 'denied' || session.status === 'error') &&
      <p className="dt-error">{session.error || '授权未完成或已过期，请点击上方按钮重新获取验证码。'}</p>}
    <details style={{ marginTop: 8 }}>
      <summary className="dt-textlink" style={{ cursor: 'pointer' }}>手动粘贴令牌（Personal Access Token）</summary>
      <div className="dt-row-buttons" style={{ marginTop: 8, display: 'flex', gap: 8, alignItems: 'center' }}>
        <input className="dt-input" type="password" placeholder="ghp_… 或 github_pat_…" value={tokenInput}
          onChange={event => setTokenInput(event.target.value)} style={{ flex: 1 }} />
        <Button variant="primary" size="sm" disabled={busy || !tokenInput.trim()} onClick={() => void saveToken()}>验证并保存</Button>
      </div>
    </details>
    {message && <p className="dt-hint" role="status">{message}</p>}
    {error && <p className="dt-error" role="alert">{error}</p>}
  </div>
}

interface BridgeInfo { endpoint: string; loggedIn: boolean; userId?: string; tokenRequired?: boolean }

export function OneBotConnectTools({ kind }: { kind: string }) {
  const { t, call } = usePanel()
  const { settings, reload } = useSettings()
  const source = settings.sources.find(item => item.id === kind)
  const savedEndpoint = String(source?.value.config.endpoint ?? 'http://127.0.0.1:3000')
  const savedToken = ''
  const [endpoint, setEndpoint] = useState(savedEndpoint)
  const [token, setToken] = useState(savedToken)
  const [bridges, setBridges] = useState<BridgeInfo[]>()
  const [qrImage, setQrImage] = useState<string>()
  const [qrUnsupported, setQrUnsupported] = useState(false)
  const [statusText, setStatusText] = useState<string>()
  const [error, setError] = useState<string>()
  const [scanning, setScanning] = useState(false)

  useEffect(() => { if (!endpoint && savedEndpoint) setEndpoint(savedEndpoint) }, [savedEndpoint])

  // Poll login status while scanning or after a QR is displayed.
  useEffect(() => {
    if (!scanning || !endpoint) return
    let stop = false
    const timer = setInterval(async () => {
      try {
        const st = await call('POST connect/onebot/status', { body: { endpoint, token, kind } }) as { reachable: boolean; authFailed: boolean; loggedIn: boolean; userId?: string; saved: boolean; eventEndpoint?: string }
        if (stop) return
        if (st.authFailed) { setStatusText('网关拒绝了 Token：请填入网关启动时打印的 access token（没有设置可留空）。'); return }
        if (!st.reachable) { setStatusText('连不上该网关地址：请确认网关已启动，或点击「自动查找本机网关」。'); return }
        if (st.loggedIn) {
          setStatusText(`✓ 已登录 QQ ${st.userId ?? ''}，已自动保存接口地址与 Token${st.eventEndpoint ? '、事件 WebSocket' : ''}（无需重启，立即开始接收消息）`)
          setScanning(false)
          await reload()
          return
        }
        setStatusText('网关已连接，但 QQ 尚未登录——请扫码或在网关页面登录，登录后这里会自动保存并上线…')
      } catch { /* keep polling */ }
    }, 4000)
    return () => { stop = true; clearInterval(timer) }
  }, [scanning, endpoint, token])

  const discover = async () => {
    setError(undefined)
    const res = await call('POST connect/onebot/discover', { body: {} }) as { bridges?: BridgeInfo[] }
    setBridges(res.bridges ?? [])
    if (res.bridges?.length) {
      setEndpoint(res.bridges[0]!.endpoint)
      setStatusText(`找到 ${res.bridges.length} 个本机网关，已填入 ${res.bridges[0]!.endpoint}`)
    } else setStatusText('本机常见端口（3000/3001/8080/6099 等）没有发现运行中的 OneBot 网关，请先启动你的网关程序，或手动填地址。')
  }

  const loadQr = async () => {
    setError(undefined); setQrUnsupported(false)
    const res = await call('POST connect/onebot/qr', { body: { endpoint } }) as { supported: boolean; qrcodeBase64?: string; url?: string }
    if (res.supported && res.qrcodeBase64) {
      setQrImage(res.qrcodeBase64)
      setScanning(true)
      setStatusText('请用手机 QQ 扫描下方二维码登录（登录成功后自动保存并上线）')
    } else if (res.supported && res.url) {
      setQrUnsupported(false)
      window.open(res.url, '_blank', 'noopener')
      setScanning(true)
      setStatusText('已在新窗口打开网关二维码页，扫码后这里会自动检测登录并保存。')
    } else {
      setQrImage(undefined)
      setQrUnsupported(true)
      setScanning(true)
      setStatusText('该网关没有在 HTTP 端口公开二维码接口。请在下方打开网关自己的登录窗口扫码（或本机 QQ 客户端扫码），扫完这里会自动检测登录并保存。')
    }
  }

  return <div className="dt-connect-tools" style={{ padding: '4px 0 8px' }}>
    {kind === 'qq' && <BundledBridgeBox kind={kind} />}
    <div className="dt-row-title" style={{ marginBottom: 6 }}>一键连接与扫码登录（扫完自动保存，不重启）</div>
    <div className="dt-row-buttons" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <Button variant="primary" size="sm" onClick={() => void discover()}>自动查找本机网关</Button>
      <input className="dt-input" value={endpoint} onChange={event => setEndpoint(event.target.value)} placeholder="http://127.0.0.1:3000" style={{ minWidth: 220 }} />
      <input className="dt-input" type="password" value={token} onChange={event => setToken(event.target.value)} placeholder="网关 Token（可留空）" />
      <Button variant="primary" size="sm" onClick={() => void loadQr()}>获取登录二维码</Button>
    </div>
    {bridges && bridges.length > 0 && <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {bridges.map(b => <Tag key={b.endpoint} tone={b.loggedIn ? 'success' : 'neutral'}>{b.endpoint}{b.loggedIn ? ` (已登录 ${b.userId ?? ''})` : ' (需 Token)'}</Tag>)}
    </div>}
    {qrImage && <div style={{ marginTop: 10 }}><img src={qrImage} alt="QQ login QR code" style={{ maxWidth: 240, maxHeight: 240, background: '#fff', padding: 8 }} /></div>}
    {qrUnsupported && <div className="dt-row-buttons" style={{ marginTop: 8 }}>
      <a className="dt-field-link" href={endpoint} target="_blank" rel="noreferrer noopener">打开网关登录 / 管理页面扫码 ↗</a>
    </div>}
    {statusText && <p className="dt-hint" role="status" style={{ marginTop: 8 }}>{statusText}{scanning ? '（自动检测中…）' : ''}</p>}
    {error && <p className="dt-error">{error}</p>}
  </div>
}

export function LiveModelsSection() {
  const { t, call } = usePanel()
  const [sessions, setSessions] = useState<{ id: string; label: string; kind: string; provider: string; model: string; reasoningEffort?: string }[]>([])
  useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const res = await call('GET live-models')
        if (active) setSessions(res.sessions)
      } catch { /* panel not ready */ }
    }
    void load()
    const timer = setInterval(() => void load(), 8000)
    return () => { active = false; clearInterval(timer) }
  }, [])
  return <Section title={t('liveModelsTitle')}>
    {sessions.length === 0 ? <Hint>暂无正在运行的会话</Hint> : <ul className="dt-list">
      {sessions.map(s => <li key={`${s.kind}:${s.id}`} className="dt-row">
        <div className="dt-row-main">
          <div className="dt-row-title">{s.label} <Tag tone="neutral">{s.kind}</Tag></div>
          <div className="dt-row-meta"><span>{s.provider}/{s.model}</span>{s.reasoningEffort && <span> · 思考档位 {s.reasoningEffort}</span>}</div>
        </div>
      </li>)}
    </ul>}
  </Section>
}

interface BridgePollView {
  bridge?: { phase: string; percent: number; message: string; endpoint: string; downloadedBytes: number; totalBytes: number }
  reachable?: boolean
  loggedIn?: boolean
  userId?: string
  saved?: boolean
  qr?: string
  qrAgeSeconds?: number
}

/** Bundled self-contained pure-protocol OneBot bridge: one click downloads, starts, shows QR and auto-saves on scan. */
export function BundledBridgeBox({ kind }: { kind: 'qq' | 'wechat' | 'wecom' }) {
  const { call } = usePanel()
  const { reload } = useSettings()
  const [poll, setPoll] = useState<BridgePollView>()
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [signApiUrl, setSignApiUrl] = useState('')
  const [signToken, setSignToken] = useState('')

  useEffect(() => {
    if (!running) return
    let stop = false
    const tick = async () => {
      try {
        const next = await call('POST connect/onebot/bridge-poll', { body: { kind } }) as BridgePollView
        if (stop) return
        setPoll(next)
        if (next.loggedIn && next.saved) {
          setRunning(false)
          await reload()
        }
      } catch { /* keep polling */ }
    }
    void tick()
    const timer = setInterval(() => void tick(), 2500)
    return () => { stop = true; clearInterval(timer) }
  }, [running, kind])

  const start = async (force = false) => {
    setBusy(true)
    setError(undefined)
    try {
      await call('POST connect/onebot/bridge-start', { body: { force, kind, ...(signApiUrl.trim() ? { signApiUrl: signApiUrl.trim() } : {}), ...(signToken.trim() ? { signToken: signToken.trim() } : {}) } })
      setRunning(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const b = poll?.bridge
  return <div style={{ marginBottom: 12, padding: '10px 12px', border: '1px solid var(--dt-border, #3336)', borderRadius: 8 }}>
    <div className="dt-row-title" style={{ marginBottom: 4 }}>一键启动独立 QQ 桥（自带协议运行时，不用本机先装 QQ 客户端）</div>
    <p className="dt-hint" style={{ margin: '0 0 8px' }}>点下面按钮从国内 npm 镜像自动下载纯协议引擎（约 8 MB）并启动，在本机开启标准 OneBot 11 接口。手机 QQ 扫码成功后自动回填地址、Token 与事件 WebSocket 上线（不重启 DSH）。腾讯当前风控要求协议端配置签名服务（Sign API），有可用的签名服务地址和 Token 就填在下面；没有签名服务或已有 NapCat / SnowLuma / Lagrange 网关时，请直接用下方的「自动查找本机网关」连接。</p>
    <details style={{ marginBottom: 8 }} open={Boolean(signApiUrl)}>
      <summary className="dt-hint" style={{ cursor: 'pointer' }}>签名服务（Sign API）设置（已有签名服务时填写）</summary>
      <div className="dt-row-buttons" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
        <input className="dt-input" value={signApiUrl} onChange={e => setSignApiUrl(e.target.value)} placeholder="签名服务地址，例如 https://sign.example.com/" style={{ minWidth: 260 }} />
        <input className="dt-input" type="password" value={signToken} onChange={e => setSignToken(e.target.value)} placeholder="签名 Token（如服务需要）" style={{ minWidth: 200 }} />
      </div>
    </details>
    <div className="dt-row-buttons" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Button variant="primary" size="sm" disabled={busy || running} onClick={() => void start(false)}>
        {running ? '正在运行 / 下载中…' : (b?.phase === 'ready' || poll?.reachable ? '启动并获取二维码' : '一键下载并启动内置 QQ 桥')}
      </Button>
      {(b?.phase === 'error' || (b?.phase === 'ready' && !running && !poll?.loggedIn)) &&
        <Button size="sm" onClick={() => void start(true)}>重新下载/重启桥</Button>}
      {running && !poll?.loggedIn && <Tag tone="neutral">扫码状态自动检测中</Tag>}
      {poll?.loggedIn && <Tag tone="success">✓ 已登录 QQ {poll.userId ?? ''}{poll.saved ? '，已自动保存上线' : ''}</Tag>}
    </div>
    {b && b.message && <p className="dt-hint" role="status" style={{ marginTop: 8 }}>
      {b.message}{b.phase === 'downloading' && b.totalBytes > 0 ? `（${Math.round(b.downloadedBytes / 1048576)} / ${Math.round(b.totalBytes / 1048576)} MB）` : ''}
    </p>}
    {running && !poll?.loggedIn && b?.phase === 'ready' && !poll?.qr && <p className="dt-hint">桥已启动，正在向腾讯服务器请求登录二维码，稍等几秒会自动显示…</p>}
    {poll?.qr && !poll?.loggedIn && <div style={{ marginTop: 10 }}><img src={poll.qr} alt="QQ login QR code" style={{ maxWidth: 240, maxHeight: 240, background: '#fff', padding: 8 }} /></div>}
    {error && <p className="dt-error">{error}</p>}
  </div>
}

/** Feishu: paste AppID + AppSecret, verify bot identity in an isolated lark-cli profile and save (no manual CLI commands). */
export function FeishuConnectTools() {
  const { call } = usePanel()
  const { reload } = useSettings()
  const [appId, setAppId] = useState('')
  const [appSecret, setAppSecret] = useState('')
  const [brand, setBrand] = useState<'feishu' | 'lark'>('feishu')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [okMsg, setOkMsg] = useState<string>()

  const submit = async () => {
    setBusy(true); setError(undefined); setOkMsg(undefined)
    try {
      const res = await call('POST connect/feishu/auto', { body: { appId, appSecret, brand } }) as { ok: boolean; error?: string; step?: string; name?: string; botId?: string; saved?: boolean }
      if (!res.ok) {
        setError(res.error || '配置校验未通过，请核对 AppID 与 App Secret')
      } else {
        setAppSecret('')
        setOkMsg(`✓ 机器人「${res.name ?? ''}」凭据已校验通过并自动保存启用（独立配置，不影响你电脑上其它飞书工具，无需重启）。接下来把机器人拉进要接收消息的群，并在下方「接收的群」点「刷新群列表」勾选即可。`)
        await reload()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return <div className="dt-connect-tools" style={{ padding: '4px 0 8px' }}>
    <div className="dt-row-title" style={{ marginBottom: 6 }}>填 AppID / AppSecret 一键开通（自动配置身份并校验，不用敲命令行）</div>
    <p className="dt-hint" style={{ margin: '0 0 8px' }}>凭据写入插件专属隔离目录的 lark-cli 配置并设为纯机器人身份，不覆盖你本机已有的飞书配置。需要先在本机装有 lark-cli（未装会给出一条安装命令）。</p>
    <div className="dt-row-buttons" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <input className="dt-input" value={appId} onChange={e => setAppId(e.target.value)} placeholder="App ID（cli_ 开头）" style={{ minWidth: 200 }} />
      <input className="dt-input" type="password" value={appSecret} onChange={e => setAppSecret(e.target.value)} placeholder="App Secret" style={{ minWidth: 220 }} />
      <select className="dt-input" value={brand} onChange={e => setBrand(e.target.value as 'feishu' | 'lark')}>
        <option value="feishu">飞书（国内）</option>
        <option value="lark">Lark（海外）</option>
      </select>
      <Button variant="primary" size="sm" disabled={busy || !appId || !appSecret} onClick={() => void submit()}>{busy ? '正在校验…' : '自动校验并开通'}</Button>
      <a className="dt-field-link" href={brand === 'lark' ? 'https://open.larksuite.com/app' : 'https://open.feishu.cn/app'} target="_blank" rel="noreferrer noopener">打开应用后台获取凭据 ↗</a>
    </div>
    {error && <p className="dt-error">{error}</p>}
    {okMsg && <p className="dt-hint" role="status">{okMsg}</p>}
  </div>
}
