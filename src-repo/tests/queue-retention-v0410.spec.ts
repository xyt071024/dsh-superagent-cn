/** v0.4.10: outbox concurrency isolation, settled-receipt retention, mail threading and intake idempotency. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PostalMime from 'postal-mime'
import { Store, SCHEMA_VERSION } from '../src/app/store.ts'
import { Effects, Later } from '../src/app/effects.ts'
import { Outbox, type OutboxHost } from '../src/app/outbox.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { Commands } from '../src/infra/commands.ts'
import { Engine, MemoryRepositories, threadKey } from '../src/core/index.ts'
import type { OutboundMessage, Ticket, Trigger } from '../src/core/index.ts'
import { MailConfigSchema, mailKind, mimeTrigger, sendMail, triggerOf } from '../src/sources/mail.ts'

const sendMailMock = vi.fn(async (..._args: unknown[]) => ({ messageId: 'mock' }))
const closeMock = vi.fn()
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: sendMailMock, close: closeMock })) },
}))

const directories: string[] = []
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true })
  sendMailMock.mockClear(); closeMock.mockClear()
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-v0410-queue-'))
  directories.push(dir)
  return dir
}

function makeOutbox(send: OutboxHost['sources']['send'], options?: ConstructorParameters<typeof Outbox>[1]) {
  const store = new Store(join(tempDir(), 'outbox.sqlite'))
  const effects = new Effects(store, new HealthBoard())
  const host: OutboxHost = {
    store, effects,
    sources: { instance: (id: string) => ({ enabled: true, id }) as never, channelAllowed: () => true, send },
    commands: new Commands(() => ({}) as never, {}, new AbortController().signal),
    paused: () => false,
  }
  const outbox = new Outbox(host, options)
  effects.start()
  cleanups.push(async () => { outbox.dispose(); await effects.drain(); try { store.close() } catch { /* already closed */ } })
  return { store, effects, outbox }
}

const msg = (id: string, ticketId: string | undefined, thread: string, source = 'mail'): OutboundMessage => ({
  id, channel: { source, thread, address: {} }, text: id, kind: 'reply', ...ticketId ? { ticketId } : {},
})

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void, reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

describe('Outbox concurrency isolation', () => {
  it('delivers another channel while a slow SMTP send is still in flight, keeping one ticket group in order', async () => {
    const slow = deferred<'sent'>()
    const started: string[] = []
    const finished: string[] = []
    const { outbox } = makeOutbox(async message => {
      started.push(message.id)
      if (message.id === 'slow-a') await slow.promise
      finished.push(message.id)
      return 'sent'
    })
    outbox.send(msg('slow-a', 't1', 'mail:c1', 'mail'))
    outbox.send(msg('fast-b', 't2', 'qq:c2', 'qq'))
    outbox.send(msg('later-a', 't1', 'mail:c1', 'mail'))

    await vi.waitFor(() => expect(finished).toContain('fast-b'))
    // A second message of the same ticket+thread stays queued behind the in-flight `slow-a`.
    expect(started).not.toContain('later-a')
    expect(outbox.status('slow-a')).toBe('pending')
    expect(outbox.status('later-a')).toBe('pending')

    slow.resolve('sent')
    await outbox.sent()
    expect(outbox.status('slow-a')).toBe('sent')
    expect(outbox.status('later-a')).toBe('sent')
    expect(started.indexOf('slow-a')).toBeLessThan(started.indexOf('later-a'))
    expect(finished.indexOf('slow-a')).toBeLessThan(finished.indexOf('later-a'))
  })

  it('never runs two messages of one pending group concurrently and keeps rowid order on group completion', async () => {
    let inFlight = 0, maxInFlight = 0
    const order: string[] = []
    const { outbox } = makeOutbox(async message => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      try {
        await new Promise(resolve => setTimeout(resolve, 15))
        order.push(message.id)
        return 'sent'
      } finally { inFlight -= 1 }
    })
    outbox.send(msg('m1', 't1', 'mail:c1'))
    outbox.send(msg('m2', 't1', 'mail:c1'))
    outbox.send(msg('m3', 't1', 'mail:c1'))
    await outbox.sent()
    expect(maxInFlight).toBe(1)
    expect(order).toEqual(['m1', 'm2', 'm3'])
    expect(['m1', 'm2', 'm3'].map(id => outbox.status(id))).toEqual(['sent', 'sent', 'sent'])
  })

  it('still holds later messages of a failing ticket behind it after FAILURES_BEFORE_ERROR attempts', async () => {
    const sent: string[] = []
    const { outbox } = makeOutbox(async message => {
      if (message.id === 'ack-fail') throw new Error('smtp down')
      sent.push(message.id)
      return 'sent'
    })
    outbox.send(msg('ack-fail', 't1', 'mail:c1'))
    await outbox.sent()
    outbox.send(msg('result-ok', 't1', 'mail:c1'))
    await outbox.sent()
    expect(outbox.status('result-ok')).toBe('pending')
    expect(sent).toEqual([])
  })

  it('sends 4 same-group messages strictly 1-2-3-4 without any 5s Later backoff delay', async () => {
    const started: string[] = []
    const finished: string[] = []
    const times: number[] = []
    const { store, outbox } = makeOutbox(async message => {
      started.push(message.id)
      await new Promise(resolve => setTimeout(resolve, 40))
      finished.push(message.id)
      return 'sent'
    })
    const t0 = Date.now()
    for (const id of ['m1', 'm2', 'm3', 'm4']) outbox.send(msg(id, 't1', 'mail:c1'))
    await outbox.sent()
    times.push(Date.now() - t0)
    expect(orderGroupOrder(finished)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(orderGroupOrder(started)).toEqual(['m1', 'm2', 'm3', 'm4'])
    // 4 x 40ms of real work (~160ms); a 5s Later backoff per hop would take >= 15s.
    expect(times[0]!).toBeLessThan(3000)
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM effect WHERE kind = 'reply' AND attempts > 0").get()?.n).toBe(0)
    function orderGroupOrder(list: string[]) { return list }
  })

  it('leaves an unref timer and stops pruning cleanly once the store closes', () => {
    vi.useFakeTimers()
    try {
      const dir = mkdtempSync(join(tmpdir(), 'sa-v0410-timer-'))
      directories.push(dir)
      const store = new Store(join(dir, 'outbox.sqlite'))
      const effects = new Effects(store, new HealthBoard())
      const outbox = new Outbox({
        store, effects, sources: { instance: () => ({ enabled: true }) as never, channelAllowed: () => true, send: async () => 'sent' },
        commands: new Commands(() => ({}) as never, {}, new AbortController().signal), paused: () => true,
      }, { pruneIntervalMs: 1000 })
      expect((outbox as unknown as { pruneTimer?: { hasRef?: () => boolean } }).pruneTimer?.hasRef?.()).toBe(false)
      store.close()
      vi.advanceTimersByTime(3500) // store closed: first tick catches and disposes without throwing
      expect((outbox as unknown as { pruneTimer?: unknown }).pruneTimer).toBeUndefined()
      vi.useRealTimers()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Outbox settled receipt retention', () => {
  it('prunes old sent/dropped receipts by retention window and limit, never touching pending or legacy undated sent rows', async () => {
    const { store, outbox } = makeOutbox(async () => 'sent')
    const now = Date.parse('2027-01-10T00:00:00.000Z')
    const old = new Date(now - 10 * 24 * 3600 * 1000).toISOString()
    const recent = new Date(now - 3600 * 1000).toISOString()
    const seed = (id: string, outcome: 'sent' | 'channelGone' | null, settledAt?: string) => {
      const message = msg(id, 't1', 'mail:c1')
      store.receipts.add(message)
      if (outcome) store.receipts.settle(message, outcome)
      if (settledAt) store.db.prepare('UPDATE outbox SET value = json_patch(value, ?) WHERE id = ?')
        .run(JSON.stringify({ settledAt }), id)
    }
    seed('old-sent', 'sent', old)
    seed('old-dropped', 'channelGone', old)
    seed('recent-sent', 'sent', recent)
    seed('pending-ancient', null)
    seed('legacy-sent-no-date', 'sent')
    store.db.prepare('UPDATE outbox SET value = json_remove(value, \'$.settledAt\') WHERE id = \'legacy-sent-no-date\'').run()

    expect(outbox.prune(now)).toBe(2)
    expect(store.receipts.get('old-sent')).toBeUndefined()
    expect(store.receipts.get('old-dropped')).toBeUndefined()
    expect(store.receipts.get('recent-sent')?.status).toBe('sent')
    expect(store.receipts.get('pending-ancient')?.status).toBe('pending')
    expect(store.receipts.get('legacy-sent-no-date')?.status).toBe('sent')

    // Limit caps how many settled rows one pass deletes.
    seed('old-sent-2', 'sent', old)
    expect(store.receipts.pruneSettled({ olderThanMs: 7 * 24 * 3600 * 1000, limit: 0, nowMs: now })).toBe(0)
    expect(store.receipts.pruneSettled({ olderThanMs: 0, limit: 10, nowMs: now })).toBe(2)
    expect(store.receipts.get('pending-ancient')?.status).toBe('pending')

    // SCHEMA_VERSION stays untouched and a separate reader sees the same retained receipts and schema.
    const path = String((store.db.prepare('PRAGMA database_list').get() as { file: string }).file)
    const reopened = new Store(path)
    try {
      expect(reopened.get('schema')).toBe(SCHEMA_VERSION)
      expect(reopened.receipts.get('pending-ancient')?.status).toBe('pending')
    } finally { reopened.close() }
  })
})

describe('Mail threading and SMTP reply headers', () => {
  const config = MailConfigSchema.parse({ address: 'agent@example.com', secret: 'pw' })
  const build = (headers: string[], body = 'hello') => [
    'From: alice@example.com', 'To: agent@example.com', 'Subject: Re: Bug report', ...headers, '', body,
  ].join('\r\n')

  it('links replies via In-Reply-To or References root into one thread while keeping trigger.id unchanged', () => {
    const root = triggerOf(build(['Message-ID: <root@example.com>'], 'root body'), config, 'INBOX', 1)!
    const reply = triggerOf(build(['Message-ID: <reply@example.com>', 'In-Reply-To: <root@example.com>'], 'reply body'), config, 'INBOX', 2)!
    const replyRef = triggerOf(build(['Message-ID: <reply2@example.com>', 'References: <root@example.com> <mid@example.com>'], 'another'), config, 'INBOX', 3)!

    expect(root.threads[0]!.id).toBe('mail:<root@example.com>')
    expect(reply.id).toBe('mail:<reply@example.com>')
    expect(reply.threads[0]!.id).toBe('mail:<root@example.com>')
    expect(reply.channel!.thread).toBe(reply.threads[0]!.id)
    expect(replyRef.threads[0]!.id).toBe('mail:<root@example.com>')
    expect(reply.channel!.address).toMatchObject({ inReplyTo: '<reply@example.com>' })
    expect(String(reply.channel!.address.references)).toContain('<reply@example.com>')
    expect(reply.meta.inReplyTo).toBe('<root@example.com>')
    expect(reply.meta.from).toBe('alice@example.com')
    expect(reply.channel!.address.subject).toBe('Re: Bug report')
  })

  it('threads PostalMime messages by In-Reply-To/References and avoids Re: Re: subjects', async () => {
    const raw = build(['Message-ID: <m2@example.com>', 'In-Reply-To: <m1@example.com>', 'References: <m1@example.com>'])
    const parsed = await PostalMime.parse(raw)
    const trigger = mimeTrigger(parsed, config, 'INBOX', 2)!
    expect(trigger.threads[0]!.id).toBe('mail:<m1@example.com>')
    expect(trigger.channel!.thread).toBe('mail:<m1@example.com>')
    expect(trigger.channel!.address.subject).toBe('Re: Bug report')
  })

  it('passes inReplyTo and references through sendMail and the channel sender to nodemailer SMTP', async () => {
    await sendMail(config, 'bob@example.com', 'Re: Bug report', 'body', { inReplyTo: '<reply@example.com>', references: '<root@example.com> <reply@example.com>' })
    expect(sendMailMock).toHaveBeenCalledWith(expect.objectContaining({
      to: 'bob@example.com', subject: 'Re: Bug report',
      inReplyTo: '<reply@example.com>', references: '<root@example.com> <reply@example.com>',
    }))

    await mailKind.channel!.send({ host: undefined, config, commands: undefined } as never, {
      id: 'out-1', kind: 'reply', text: 'answer',
      channel: { source: 'mail', thread: 'mail:<root@example.com>', address: {
        to: 'bob@example.com', subject: 'Re: Bug report', inReplyTo: '<reply@example.com>', references: '<root@example.com> <reply@example.com>',
      } },
    })
    expect(sendMailMock).toHaveBeenLastCalledWith(expect.objectContaining({
      inReplyTo: '<reply@example.com>', references: '<root@example.com> <reply@example.com>', subject: 'Re: Bug report',
    }))
  })
})

describe('Intake idempotency and filtered dedupe', () => {
  function setup(listened = true) {
    const repo = new MemoryRepositories()
    const events: string[] = []
    const ticket: Ticket = {
      id: 't1', title: 'T', decisionId: 'd1',
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'chat', id: 'u' }, scope: '' },
      channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
      origin: { triggerId: 'origin', triggerIds: ['origin'] },
    }
    repo.tickets.save(ticket)
    repo.threads.save({ key: 'chat:c1', ref: { source: 'chat', id: 'c1' }, createdAt: '', subscriptions: ['t1'], correlated: [], pending: [], meta: {} })
    const engine = new Engine({
      repo, scope: { scope: () => listened ? { listened: true, observed: false } : { listened: false, reason: 'ignored' } },
      policy: () => ({ version: 'v1', paused: false, evalTimeoutMs: 60_000, gate: () => ({ admissible: false, reason: 'x' }), revalidate: () => true, admitsInferred: () => false }) as never,
      assessor: { request: vi.fn(), release: vi.fn() } as never,
      executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() } as never,
      outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() },
      emit: event => { if (event.type === 'trigger.received') events.push(String(event.data.triggerId)) },
    })
    return { repo, engine, events }
  }

  it('never re-emits trigger.received or duplicates thread.pending, ticket inputs and undelivered on repeated trigger.id', () => {
    const { repo, engine, events } = setup()
    const trigger: Trigger = {
      id: 'chat:msg-1', source: 'chat', threads: [{ source: 'chat', id: 'c1' }], actor: { source: 'chat', id: 'u' },
      human: true, addressed: 'direct', at: '2026-12-01T00:00:00.000Z', text: 'hi', meta: { messageId: 'msg-1' },
    }
    // A bot message fans out to the subscribed ticket's inputs and queues on thread.pending (workers do not decide bots).
    const botTrigger = { ...trigger, human: false }
    expect(engine.receive(botTrigger)).toBe('stored')
    const pendingBefore = repo.threads.get(threadKey(trigger.threads[0]!))!.pending
    expect(pendingBefore).toEqual(['chat:msg-1'])
    expect(engine.receive({ ...botTrigger, at: '2026-12-01T00:05:00.000Z' })).toBe('duplicate')
    const savedTicket = repo.tickets.get('t1')!
    expect(events).toEqual(['chat:msg-1'])
    expect(repo.threads.get(threadKey(trigger.threads[0]!))!.pending).toEqual(pendingBefore)
    expect(savedTicket.inputs.filter(input => input.kind === 'trigger')).toHaveLength(1)
    expect(savedTicket.undelivered).toHaveLength(1)
  })

  it('retains filtered triggers for idempotent deduplication without fanout', () => {
    const { repo, engine, events } = setup(false)
    const trigger: Trigger = {
      id: 'chat:filtered-1', source: 'chat', threads: [{ source: 'chat', id: 'c1' }], actor: { source: 'chat', id: 'u' },
      human: true, addressed: 'direct', at: '2026-12-01T00:00:00.000Z', text: 'hi', meta: {},
    }
    expect(engine.receive(trigger)).toBe('filtered')
    expect(engine.receive(trigger)).toBe('duplicate')
    expect(repo.triggers.get(trigger.id)).toBeDefined()
    expect(repo.triggers.disposition(trigger.id)?.filtered).toBeDefined()
    expect(repo.threads.get('chat:c1')!.pending).toEqual([])
    expect(events).toEqual([])
  })
})
