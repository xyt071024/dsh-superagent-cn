/**
 * Mail Source: reads an IMAP inbox and replies over SMTP.
 *
 * One kind serves QQ Mail, Gmail and any other IMAP host, because they differ only in host name and credentials. The
 * policy list is what keeps an inbox usable: without it every stranger who finds the address becomes a candidate.
 *
 * A mail is addressed to the agent when it arrives, which is the point of an inbox; the Policy decides whether its sender
 * may originate work. Only mail from a listed sender becomes an explicit request.
 */
import { z } from 'zod'
import PostalMime, { type Email } from 'postal-mime'
import nodemailer from 'nodemailer'
import { key } from '../core/index.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { OutboundMessage, ScopeResult, Trigger } from '../core/index.ts'
import type { ContextMessage, FieldSpec, SourceChannel, SourceKind, ThreadContext } from './kind.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { ImapClient } from './imap.ts'
import { pause } from './poll.ts'
import { KV } from '../kv.ts'

export const SOURCE = 'mail'

/**
 * `secret` is the app password the provider issues, not the account password: QQ Mail and Gmail both refuse a normal
 * password to an IMAP client, and both issue a separate one for it.
 */
export const MailConfigSchema = z.object({
  // Allow an empty address so a blank/disabled mailbox passes schema validation; runtime pauses on mailConfigProblem.
  address: z.string().trim().refine(value => value === '' || /^[^\s@]+@[^\s@]+$/.test(value), 'name@example.com').default(''),
  imapHost: z.string().trim().default('imap.qq.com'),
  imapPort: z.number().int().min(1).max(65535).default(993),
  imapSecure: z.boolean().default(true),
  smtpHost: z.string().trim().default('smtp.qq.com'),
  smtpPort: z.number().int().min(1).max(65535).default(465),
  smtpSecure: z.boolean().default(true),
  secret: z.string().trim().default(''),
  /** Mailboxes to read, comma separated; empty reads INBOX only. */
  mailboxes: z.string().trim().default('INBOX'),
  /** Most recent messages to read per poll. */
  window: z.number().int().min(1).max(50).default(5),
  pollSeconds: z.number().int().min(30).max(3600).default(120),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
})
export type MailConfig = z.infer<typeof MailConfigSchema>

/** Returns an error health once `failures` consecutive polls fail, so one network interruption stays quiet. */
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}

export const mailboxesOf = (text: string): string[] => {
  const names = text.split(/[\s,]+/).map(entry => entry.trim()).filter(Boolean)
  return names.length ? names : ['INBOX']
}

/** Report incomplete inbound settings before attempting a network connection. */
export function mailConfigProblem(config: MailConfig): Health | undefined {
  if (!config.address) return health('paused', 'mailMissingAddress')
  if (!config.secret) return health('paused', 'mailMissingSecret')
  if (!config.imapHost) return health('paused', 'mailMissingImapHost')
  return undefined
}

/** A successful IMAP read does not verify the outbound SMTP service. */
export function mailReadHealth(config: MailConfig, received: number): Health {
  return config.smtpHost ? health('ready', 'mailImapReady', { count: String(received) })
    : health('error', 'mailMissingSmtpHost')
}

/** Decodes the RFC 2047 encoded words a mail header uses for a non-ASCII sender or subject. */
export function decodeHeader(text: string): string {
  return text.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset: string, encoding: string, payload: string) => {
    try {
      if (encoding.toUpperCase() === 'B') return Buffer.from(payload, 'base64').toString(charset === 'utf-8' || /^utf-?8$/i.test(charset) ? 'utf8' : 'latin1')
      // Q encoding: an underscore is a space, an `=XX` sequence is one byte.
      const bytes = payload.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      return Buffer.from(bytes, 'latin1').toString('utf8')
    } catch { return whole }
  })
}

/** Reads one header field from a raw message head; a folded continuation line is appended. */
function header(raw: string, name: string): string {
  const match = new RegExp(`^${name}:\\s*((?:[^\\r\\n]|\\r?\\n[ \\t])*)`, 'im').exec(raw)
  return match ? decodeHeader(match[1]!.replace(/\r?\n[ \t]+/g, ' ').trim()) : ''
}

/** A bare address out of `Name <a@b>`, already decoded. */
function addressOf(value: string): string {
  return (/<([^>]+)>/.exec(value)?.[1] ?? value).trim().toLowerCase()
}

/** The text a person wrote: the plain part when the message is multipart, otherwise the body itself. */
export function bodyOf(raw: string): string {
  // The head ends at the first blank line; everything after it is the body as sent.
  const split = /\r?\n\r?\n/.exec(raw)
  if (!split) return ''
  return raw.slice(split.index + split[0].length).slice(0, 8_000).trim()
}

/** Extracts message IDs (`<...>`) from a References or In-Reply-To header value. */
function messageIdsOf(value: string): string[] {
  const ids = [...value.matchAll(/<[^<>]+>/g)].map(match => match[0])
  return ids.length ? ids : value.split(/[\s,]+/).map(part => part.trim()).filter(Boolean)
}

/** `Re:`/`Fwd:` prefixes stack only once on outbound subjects; returns a clean reply subject. */
function replySubject(subject: string): string {
  return /^(?:re|fwd?)\s*:/i.test(subject.trim()) ? subject : `Re: ${subject}`
}

interface MailHeaders { messageId: string; inReplyTo?: string; references?: string; subject: string }

function threadingOf(mail: MailHeaders): { threadId: string; address: Record<string, string>; meta: Record<string, string> } {
  const inReplyIds = mail.inReplyTo ? messageIdsOf(mail.inReplyTo) : []
  const refIds = mail.references ? messageIdsOf(mail.references) : []
  const root = inReplyIds[0] ?? refIds[0] ?? mail.messageId
  const threadId = `mail:${root}`
  const references = mail.references ? `${mail.references.trim()} ${mail.messageId}` : mail.messageId
  return {
    threadId,
    address: { subject: replySubject(mail.subject), inReplyTo: mail.messageId, references },
    meta: { ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo } : {}), ...(mail.references ? { references: mail.references } : {}) },
  }
}

/** Turns a fetched message into a Trigger, or undefined when it carries nothing a person wrote. */
export function triggerOf(raw: string, config: MailConfig, mailbox: string, seq: number): Trigger | undefined {
  const sender = addressOf(header(raw, 'From'))
  if (!sender) return undefined
  const own = config.address.toLowerCase()
  // A copy of what the agent sent comes back through the same inbox; answering it would loop.
  if (sender === own) return undefined
  const messageId = header(raw, 'Message-ID') || `${mailbox}:${seq}`
  const inReplyTo = header(raw, 'In-Reply-To')
  const references = header(raw, 'References')
  const subject = header(raw, 'Subject')
  const threading = threadingOf({ messageId, inReplyTo, references, subject })
  const date = header(raw, 'Date')
  const at = Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : new Date().toISOString()
  const text = [...subject ? [`主题：${subject}`] : [], bodyOf(raw)].filter(Boolean).join('\n\n')
  if (!text.trim()) return undefined
  return {
    id: `mail:${messageId}`,
    source: SOURCE,
    threads: [{ source: SOURCE, id: threading.threadId }],
    // An inbox receives mail addressed to it by definition; the Policy decides whether this sender may originate work.
    actor: { source: SOURCE, id: sender, name: decodeHeader(header(raw, 'From')) },
    human: true,
    addressed: 'direct',
    at,
    text,
    channel: { source: SOURCE, thread: threading.threadId, address: { to: sender, ...threading.address } },
    meta: { messageId, mailbox, seq, subject, from: sender, ...threading.meta },
  }
}

/** Extracts readable text from HTML-only mail without executing any of its content. */
export function htmlText(html: string): string {
  const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(?:br\s*\/?|\/p|\/div|\/li|\/tr)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
      if (entity[0] !== '#') return entities[entity.toLowerCase()] ?? whole
      const hex = entity[1]?.toLowerCase() === 'x'
      const value = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
      return Number.isFinite(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole
    }).trim()
}

/** Builds the inbound trigger from a parsed MIME message; attachments are not treated as the message body. */
export function mimeTrigger(mail: Email, config: MailConfig, mailbox: string, seq: number): Trigger | undefined {
  const sender = mail.from?.address?.trim().toLowerCase() ?? ''
  if (!sender || sender === config.address.toLowerCase()) return undefined
  const messageId = mail.messageId || `${mailbox}:${seq}`
  const headerValue = (name: string) => mail.headers.find(item => item.key.toLowerCase() === name.toLowerCase())?.value ?? undefined
  const inReplyTo = mail.inReplyTo || headerValue('in-reply-to')
  const references = mail.references || headerValue('references')
  const subject = mail.subject || ''
  const threading = threadingOf({ messageId, inReplyTo, references, subject })
  const at = mail.date && Number.isFinite(Date.parse(mail.date)) ? new Date(mail.date).toISOString() : new Date().toISOString()
  const body = (mail.text || (mail.html ? htmlText(mail.html) : '')).slice(0, 8000).trim()
  const text = [...subject ? [`主题：${subject}`] : [], body].filter(Boolean).join('\n\n')
  if (!text.trim()) return undefined
  return {
    id: `mail:${messageId}`, source: SOURCE, threads: [{ source: SOURCE, id: threading.threadId }],
    actor: { source: SOURCE, id: sender, name: mail.from?.name || sender }, human: true, addressed: 'direct', at, text,
    channel: { source: SOURCE, thread: threading.threadId, address: { to: sender, ...threading.address } },
    meta: { messageId, mailbox, seq, subject, from: sender, ...threading.meta },
  }
}

async function poll(ctx: SourceContext, config: MailConfig): Promise<number> {
  const client = new ImapClient({ host: config.imapHost, port: config.imapPort, secure: config.imapSecure,
    user: config.address, password: config.secret })
  let received = 0
  try {
    await client.open()
    for (const mailbox of mailboxesOf(config.mailboxes)) {
      const total = await client.select(mailbox)
      const messages = await client.newest(total, 'BODY.PEEK[]', config.window)
      for (const message of messages) {
        const mail = await PostalMime.parse(message.raw)
        // The dedupe key is the server's identity for the message, which is stable across polls.
        const stamp = mail.messageId || `${mailbox}:${message.seq}`
        const seen = new Set<string>(ctx.state.get(KV.mail.seen(config.address)) ?? [])
        if (seen.has(stamp)) continue
        const trigger = mimeTrigger(mail, config, mailbox, message.seq)
        if (trigger) { await ctx.receive(trigger); received += 1 }
        seen.add(stamp)
        ctx.state.set(KV.mail.seen(config.address), seen.size > 2000 ? [...seen].slice(-2000) : [...seen])
      }
    }
  } finally { await client.close().catch(() => undefined) }
  return received
}

async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // A mailbox needs nothing from the GitHub deployment: it polls once its own address and app password are set, and
  // reports which of those is missing itself.
  if (!ctx.config(SOURCE)) { ctx.report(SOURCE, health('paused', 'sourceOff')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<MailConfig>(SOURCE)
    if (!config) {
      ctx.report(SOURCE, health('paused', 'sourceOff'))
      await pause(5_000, signal)
      continue
    }
    const problem = mailConfigProblem(config)
    if (problem) {
      ctx.report(SOURCE, problem)
      await pause(10_000, signal)
      continue
    }
    try {
      const received = await poll(ctx, config)
      failures = 0
      ctx.report(SOURCE, { ...mailReadHealth(config, received), at: new Date().toISOString() })
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config.failuresBeforeError, error)
      if (!signal.aborted && failed) ctx.report(SOURCE, failed)
    }
    await pause(config.pollSeconds * 1000, signal)
  }
}

/** Send in-process; keep the existing SMTP host, port, TLS and app-password settings, plus optional RFC 5322 threading headers. */
export async function sendMail(config: MailConfig, to: string, subject: string, text: string,
  headers?: { inReplyTo?: string; references?: string }): Promise<void> {
  const transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    requireTLS: !config.smtpSecure,
    auth: { user: config.address, pass: config.secret },
    connectionTimeout: 90_000,
    greetingTimeout: 90_000,
    socketTimeout: 90_000,
  })
  try {
    await transport.sendMail({ from: config.address, to, subject, text,
      ...headers?.inReplyTo ? { inReplyTo: headers.inReplyTo } : {},
      ...headers?.references ? { references: headers.references } : {} })
  } finally {
    transport.close()
  }
}

const channel: SourceChannel<MailConfig> = {
  async send(host, message: OutboundMessage): Promise<'sent'> {
    const config = host.config
    if (!config.address || !config.secret) throw new Error('The Mail Source has no address or app password yet')
    const to = message.channel.address.to
    if (!to) throw new Error('Missing mail recipient')
    const subject = replySubject(message.channel.address.subject ?? 'Reply')
    await sendMail(config, to, subject, message.text, {
      inReplyTo: message.channel.address.inReplyTo, references: message.channel.address.references,
    })
    return 'sent'
  },
  link(address, links) {
    void links
    return { url: '', label: { zh: `邮件 ${address.to ?? ''}`.trim(), en: `Mail ${address.to ?? ''}`.trim() } }
  },
}

const threadContext: ThreadContext<MailConfig> = {
  messageId: trigger => String(trigger.meta.messageId ?? trigger.id),
  // Replies sharing In-Reply-To/References aggregate into one mail Thread without extra IMAP fetches; the conversation context
  // across turns comes from the inbound Triggers recorded on that Thread, while this reader returns the known message headers.
  async read(commands, trigger, part) {
    void commands
    if (part !== 'thread') return { messages: [], body: {} }
    const message: ContextMessage = { id: String(trigger.meta.messageId ?? trigger.id), from: trigger.actor.name ?? trigger.actor.id,
      at: trigger.at, text: trigger.text }
    return { messages: [message], body: { thread: trigger.threads[0]?.id ?? '', messageId: trigger.meta.messageId,
      subject: trigger.meta.subject, inReplyTo: trigger.meta.inReplyTo, references: trigger.meta.references, from: trigger.meta.from } }
  },
}

export const mailKind: SourceKind<MailConfig> = {
  kind: SOURCE,
  title: { zh: '邮箱', en: 'Mail' },
  description: {
    zh: '通过 IMAP 收信、通过 SMTP 回信，QQ 邮箱与 Gmail 等通用。收件箱里的信都算发给智能体；是否成为工单由策略的名单决定。',
    en: 'Reads an IMAP inbox and replies over SMTP, which serves QQ Mail, Gmail and any other host. Every mail in the inbox is addressed to the agent; the Policy list decides which become tickets.',
  },
  schema: MailConfigSchema,
  fields: [
    { key: 'address', type: 'text', pattern: '[^\\s@]+@[^\\s@]+', label: { zh: '邮箱地址', en: 'Mail address' },
      hint: { zh: '完整的邮箱地址，也是 IMAP/SMTP 的登录名。', en: 'The full address, which is also the IMAP and SMTP login.' } },
    { key: 'secret', type: 'password', label: { zh: '授权码', en: 'App password' },
      // A link rather than directions: the page that issues this is not reachable from here and the steps differ per
      // provider, so taking the operator straight there is the whole help worth giving.
      link: { url: 'https://service.mail.qq.com/detail/0/75', label: { zh: 'QQ 邮箱怎么拿授权码', en: 'How to get one (QQ Mail)' } },
      hint: { zh: '不是邮箱密码。QQ 邮箱要先在「设置 → 账户」开启 IMAP/SMTP 服务，再生成授权码；Gmail 用「应用专用密码」。点右边链接按提示走三步即可。',
        en: 'Not the account password. QQ Mail needs IMAP/SMTP switched on under Settings → Account, then an app password generated; Gmail needs an app password. The link walks through it.' } },
    { key: 'imapHost', type: 'text', advanced: true, label: { zh: 'IMAP 服务器', en: 'IMAP host' },
      hint: { zh: 'QQ 邮箱是 imap.qq.com，Gmail 是 imap.gmail.com。', en: 'imap.qq.com for QQ Mail, imap.gmail.com for Gmail.' } },
    { key: 'imapPort', type: 'number', advanced: true, min: 1, max: 65535, label: { zh: 'IMAP 端口', en: 'IMAP port' } },
    { key: 'imapSecure', type: 'switch', advanced: true, label: { zh: 'IMAP 使用 TLS', en: 'IMAP over TLS' } },
    { key: 'smtpHost', type: 'text', advanced: true, label: { zh: 'SMTP 服务器', en: 'SMTP host' },
      hint: { zh: 'QQ 邮箱是 smtp.qq.com，Gmail 是 smtp.gmail.com。', en: 'smtp.qq.com for QQ Mail, smtp.gmail.com for Gmail.' } },
    { key: 'smtpPort', type: 'number', advanced: true, min: 1, max: 65535, label: { zh: 'SMTP 端口', en: 'SMTP port' } },
    { key: 'smtpSecure', type: 'switch', advanced: true, label: { zh: 'SMTP 使用 TLS', en: 'SMTP over TLS' } },
    { key: 'mailboxes', type: 'text', advanced: true, label: { zh: '读取的邮箱文件夹', en: 'Mailboxes to read' },
      hint: { zh: '逗号分隔，留空只读收件箱。', en: 'Comma separated; empty reads the inbox only.' } },
    { key: 'window', type: 'number', advanced: true, min: 1, max: 50, label: { zh: '每次读取最近几封', en: 'Recent messages per poll' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 30, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
  ],
  health: ['mail'],
  scope: (): ScopeResult => ({ listened: true, observed: true, row: 'mail' }),
  channel,
  threadContext,
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[^\s@]+@[^\s@]+$/) }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的邮箱', en: 'Addresses that may originate work' },
      hint: { zh: '只有名单里的发件人写的信会成为明确的请求。名单外的信仍会被评估，但不会直接成为工单——收件箱谁都能写，这一步是必须的。',
        en: 'Only mail from a listed sender becomes an explicit request. Mail from anyone else is still assessed but never becomes a ticket: anyone can write to an inbox, so this list is what makes it safe.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '邮箱', en: 'Address' }, pattern: '[^\\s@]+@[^\\s@]+' }] }],
    explicit: { zh: '名单里的地址发来的信。', en: 'A mail from a listed address.' },
    rows: () => [{ id: 'mail', label: { zh: '来信', en: 'Mail' }, note: { zh: '都算发给它', en: 'All addressed' },
      cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } }],
  },
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_MAIL_THREAD', description: { zh: '接下工单的那封信的 Message-ID', en: 'Message-ID of the mail that started the ticket' } }],
    values: ({ trigger }) => ({ DSH_SUPERAGENT_MAIL_THREAD: String(trigger?.meta.messageId ?? '') }),
  },
}

export const name = 'dsh-superagent-mail'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(mailKind), 'mail: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, mailKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal).catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
