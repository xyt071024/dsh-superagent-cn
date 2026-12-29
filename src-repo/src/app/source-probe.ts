/** User-requested, non-delivery connectivity checks for saved source settings. */
import nodemailer from 'nodemailer'
import { KV } from '../kv.ts'
import { ImapClient } from '../sources/imap.ts'
import { MailConfigSchema } from '../sources/mail.ts'
import { assessOneBotInbound } from '../sources/qq.ts'
import type { SourceInstance } from '../sources/kind.ts'
import type { Store } from './store.ts'

export type ProbeState = 'ok' | 'missing' | 'failed' | 'unsupported' | 'unsafe' | 'auth_failed' | 'unreachable' | 'tls_failed' | 'stale' | 'unobserved'
export interface SourceProbeCheck {
  name: 'onebot' | 'inbound' | 'imap' | 'smtp'
  state: ProbeState
  lastIncomingAt?: string
  lastGroupAt?: string
  lastPrivateAt?: string
  reason?: string
}
export interface SourceProbeResult { checks: SourceProbeCheck[] }
export interface SourceProbeContext {
  store?: Pick<Store, 'get' | 'read'>
  nowMs?: number
  staleMs?: number
}

/** Classify errors without copying server text, URLs, usernames or credentials into the response. */
function failure(error: unknown): ProbeState {
  const value = error as { code?: unknown; cause?: { code?: unknown }; message?: unknown }
  const code = String(value?.code ?? value?.cause?.code ?? '')
  if (code === 'EAUTH') return 'auth_failed'
  if (/^(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ESOCKET)$/.test(code)) return 'unreachable'
  if (/TLS|CERT|SSL|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code)) return 'tls_failed'
  if (typeof value?.message === 'string' && /^NO\b/i.test(value.message)) return 'auth_failed'
  return 'failed'
}

/** 轻量探测 OneBot `/get_status`（若桥接支持且显式回报 offline/bad，则判定入站异常）。 */
async function probeOneBotStatus(baseUrl: string, headers: Record<string, string>): Promise<'ok' | 'bad' | 'unsupported'> {
  try {
    const response = await fetch(`${baseUrl}/get_status`, {
      method: 'POST', headers, body: '{}', redirect: 'error', signal: AbortSignal.timeout(3000),
    })
    if (!response.ok) return 'unsupported'
    const body = await response.json() as { status?: unknown; retcode?: unknown; data?: { online?: unknown; good?: unknown } }
    if (body?.status !== 'ok' && body?.retcode !== 0) return 'unsupported'
    if (body?.data?.online === false || body?.data?.good === false) return 'bad'
    return 'ok'
  } catch {
    return 'unsupported'
  }
}

/** Does not send messages, return endpoint responses or expose credentials. */
export async function probeSource(instance: SourceInstance, context?: SourceProbeContext): Promise<SourceProbeResult> {
  if (['qq', 'wechat', 'wecom'].includes(instance.kind)) {
    const endpoint = instance.config.endpoint
    if (typeof endpoint !== 'string' || !endpoint.trim()) return { checks: [{ name: 'onebot', state: 'missing' }] }
    try {
      const base = new URL(endpoint)
      if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw new Error('Invalid endpoint')
      const baseUrl = base.toString().replace(/\/+$/, '')
      const token = instance.config.token
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (typeof token === 'string' && token) headers.authorization = `Bearer ${token}`
      const response = await fetch(`${baseUrl}/get_login_info`, {
        method: 'POST', headers, body: '{}', redirect: 'error', signal: AbortSignal.timeout(5000),
      })
      if (response.status === 401 || response.status === 403) return { checks: [{ name: 'onebot', state: 'auth_failed' }] }
      if (!response.ok) throw new Error('Request failed')
      const reader = response.body?.getReader()
      if (!reader) throw new Error('No gateway response')
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        while (true) {
          const part = await reader.read()
          if (part.done) break
          size += part.value.byteLength
          if (size > 65536) { await reader.cancel(); throw new Error('Gateway response too large') }
          chunks.push(part.value)
        }
      } finally { reader.releaseLock() }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { status?: unknown; retcode?: unknown; data?: { user_id?: unknown } }
      // A running OneBot gateway that is not logged into QQ yet still proves reachability (and token validity above).
      // It reports `status: 'failed'` with retcode 1404 / a message like "not logged in". Treat that as reachable-but-offline
      // so a user can save the endpoint first and scan the QR code afterwards instead of hitting a save/scan deadlock.
      if (body.status !== 'ok' || body.retcode !== 0) {
        const offline = body.retcode === 1404 || /not.?login|未登录|offline/i.test(JSON.stringify(body))
        return { checks: [{ name: 'onebot', state: offline ? 'stale' : 'failed' }] }
      }
      if (!body.data?.user_id) return { checks: [{ name: 'onebot', state: 'stale' }] }
      const checks: SourceProbeCheck[] = [{ name: 'onebot', state: 'ok' }]
      if (context?.store) {
        const statusCheck = await probeOneBotStatus(baseUrl, headers)
        const inbound = typeof context.store.get === 'function' ? context.store.get(KV.qq.inbound(instance.id)) : undefined
        const stats = typeof context.store.read?.triggerStats === 'function' ? context.store.read.triggerStats('') : {}
        const statsLastAt = stats[instance.id]?.lastAt || undefined
        const assessment = assessOneBotInbound(
          {
            privateMessages: typeof instance.config.privateMessages === 'boolean' ? instance.config.privateMessages : true,
            eventEndpoint: typeof instance.config.eventEndpoint === 'string' ? instance.config.eventEndpoint : '',
          },
          inbound,
          statsLastAt,
          context.nowMs,
          context.staleMs,
        )
        checks.push({
          name: 'inbound',
          state: statusCheck === 'bad' ? 'failed' : assessment.state,
          ...(assessment.lastIncomingAt ? { lastIncomingAt: assessment.lastIncomingAt } : {}),
          ...(assessment.lastGroupAt ? { lastGroupAt: assessment.lastGroupAt } : {}),
          ...(assessment.lastPrivateAt ? { lastPrivateAt: assessment.lastPrivateAt } : {}),
          ...(statusCheck === 'bad' ? { reason: 'gatewayOffline' } : assessment.reason ? { reason: assessment.reason } : {}),
        })
      }
      return { checks }
    } catch (error) { return { checks: [{ name: 'onebot', state: failure(error) }] } }
  }
  if (instance.kind !== 'mail') return { checks: [] }
  const parsed = MailConfigSchema.safeParse(instance.config)
  if (!parsed.success) return { checks: [{ name: 'imap', state: 'missing' }, { name: 'smtp', state: 'missing' }] }
  const config = parsed.data
  const common = !!config.address && !!config.secret
  const imap = async (): Promise<ProbeState> => {
    if (!common || !config.imapHost) return 'missing'
    // The existing IMAP client has no STARTTLS support: never transmit a password on a plain connection.
    if (!config.imapSecure) return 'unsafe'
    const client = new ImapClient({ host: config.imapHost, port: config.imapPort, secure: true,
      user: config.address, password: config.secret, timeoutMs: 5000 })
    try { await client.open(); await client.select('INBOX'); return 'ok' }
    catch (error) { return failure(error) }
    finally { await client.close() }
  }
  const smtp = async (): Promise<ProbeState> => {
    if (!common || !config.smtpHost) return 'missing'
    const transport = nodemailer.createTransport({ host: config.smtpHost, port: config.smtpPort,
      secure: config.smtpSecure, requireTLS: !config.smtpSecure, auth: { user: config.address, pass: config.secret },
      connectionTimeout: 5000, greetingTimeout: 5000, socketTimeout: 5000 })
    try { await transport.verify(); return 'ok' }
    catch (error) { return failure(error) }
    finally { transport.close() }
  }
  const [inbound, outbound] = await Promise.all([imap(), smtp()])
  return { checks: [{ name: 'imap', state: inbound }, { name: 'smtp', state: outbound }] }
}
