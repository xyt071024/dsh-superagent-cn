/** Reliable outbound message delivery backed by persistent receipts and retried reply effects. */
import type { OutboundMessage, Outbox as OutboxPort, ReplyStatus } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { checkedImText } from '../infra/text.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { FAILURES_BEFORE_ERROR, Later, type Effects } from './effects.ts'
import type { Store } from './store.ts'

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: Pick<SourceRegistry, 'instance' | 'channelAllowed' | 'send'>
  readonly commands: Commands
  paused(): boolean
  /** 当某条 Outbox 回执最终落定为 sent 或 dropped（channelGone/channelIgnored）时同步通知下游订阅方（如投机草稿状态机）。 */
  onSettled?(id: string, status: ReplyStatus, outcome: 'sent' | 'channelGone' | 'channelIgnored'): void
}

export interface OutboxOptions {
  /** Maximum number of concurrent `deliver` attempts (default 12). */
  concurrency?: number
  /** Maximum age of settled receipts before pruning (default 7 days). */
  pruneAfterMs?: number
  /** Interval between automatic settled-receipt prunes (default 30 minutes). */
  pruneIntervalMs?: number
}

const DEFAULT_PRUNE_AFTER_MS = 7 * 24 * 60 * 60 * 1000

/** Matches the `outbox.pending` generated column: a non-empty ticket shares its conversation's order; unticketed messages do not. */
function orderGroup(receipt: OutboundMessage): string | undefined {
  return receipt.ticketId ? `${receipt.ticketId} ${receipt.channel.thread}` : undefined
}

/**
 * Persists outbound channel messages as receipts and delivers them concurrently through `Effects` and `SourceRegistry`.
 * Implements the core `Outbox` port for `Engine` and source contexts: different tickets or conversations deliver in parallel,
 * while messages for one ticket in one conversation keep their rowid order until an earlier message fails repeatedly.
 * Messages wait while processing is paused or their source is unavailable, and settle as dropped when the target conversation is ignored or gone.
 */
export class Outbox implements OutboxPort {
  private readonly inFlightGroups = new Map<string, Promise<void>>()
  private pruneTimer?: ReturnType<typeof setInterval>
  private readonly concurrency: number
  private readonly pruneAfterMs: number
  private stopped = false
  constructor(private readonly host: OutboxHost, options: OutboxOptions = {}) {
    this.concurrency = Math.max(1, Math.floor(options.concurrency ?? 12))
    this.pruneAfterMs = options.pruneAfterMs ?? DEFAULT_PRUNE_AFTER_MS
    const interval = options.pruneIntervalMs ?? 30 * 60 * 1000
    host.effects.handle('reply', (_payload, id) => this.deliver(id), { limit: () => host.paused() ? 0 : this.concurrency, retry: [5000, 300_000] })
    this.pruneTimer = setInterval(() => {
      try {
        this.host.store.atomic(() => { this.host.store.receipts.pruneSettled({ olderThanMs: this.pruneAfterMs }) })
      } catch {
        // The store is closed or busy during shutdown: stop pruning without surfacing an unhandled error.
        this.dispose()
      }
    }, interval)
    this.pruneTimer.unref?.()
  }
  /** Stop the background pruning timer (effects and delivery continue). */
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    if (this.pruneTimer) clearInterval(this.pruneTimer)
    this.pruneTimer = undefined
  }
  /** Record a message receipt and enqueue its delivery effect atomically; duplicate or already-sent message IDs are ignored. */
  send(message: OutboundMessage): void {
    // Validate IM reply length here; acknowledgements are already validated when decided.
    if (message.kind === 'reply' && message.channel.source === 'feishu') checkedImText(message.text)
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.get(message.id)?.status === 'sent') return; if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }
  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }
  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }
  sent(): Promise<void> { return this.host.effects.idle('reply') }
  /** Delete settled (`sent`/`dropped`) receipts older than the retention window, never touching pending receipts. */
  prune(nowMs?: number): number {
    return this.host.store.atomic(() => this.host.store.receipts.pruneSettled({ olderThanMs: this.pruneAfterMs, ...nowMs !== undefined ? { nowMs } : {} }))
  }
  private async deliver(id: string): Promise<void> {
    for (;;) {
      const receipt = this.host.store.receipts.get(id)
      if (receipt?.status !== 'pending') return
      const group = orderGroup(receipt)
      if (!group) return this.runOne(receipt)
      // Wait only on the group message currently in `sources.send` (never defer via Later for normal group serialisation).
      // When it settles we re-check `behind`: an earlier failure still below FAILURES_BEFORE_ERROR is the only case that throws Later.
      const active = this.inFlightGroups.get(group)
      if (active) { await active.catch(() => undefined); continue }
      if (this.host.store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
      return this.runGroupHead(group, id)
    }
  }

  private async runGroupHead(group: string, id: string): Promise<void> {
    let release!: () => void
    const lock = new Promise<void>(resolve => { release = resolve })
    this.inFlightGroups.set(group, lock)
    try {
      const receipt = this.host.store.receipts.get(id)
      if (receipt?.status === 'pending') await this.runOne(receipt)
    } finally {
      // Release on a macrotask after `Effects.attempt` has recorded attempts/due on the owner's effect row (and after a
      // settled predecessor's status update), so waiters re-check `behind` with fresh state and never spin on this owner.
      setTimeout(() => {
        if (this.inFlightGroups.get(group) === lock) this.inFlightGroups.delete(group)
        release()
      }, 0)
    }
  }

  private async runOne(receipt: OutboundMessage): Promise<void> {
    const { store, sources, commands } = this.host
    const fresh = store.receipts.get(receipt.id)
    if (fresh?.status !== 'pending') return
    if (!sources.instance(fresh.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    if (!sources.channelAllowed(fresh.channel)) {
      store.receipts.settle(fresh, 'channelIgnored')
      this.host.onSettled?.(fresh.id, 'dropped', 'channelIgnored')
      return
    }
    // A permanently unreachable target (such as a recalled message or deleted Issue) settles as `channelGone` so its receipt prevents retries.
    const result = await sources.send(fresh, commands)
    if (result === 'waiting') throw new Later('The Source is not installed')
    const outcome = result === 'gone' ? 'channelGone' : 'sent'
    store.receipts.settle(fresh, outcome)
    this.host.onSettled?.(fresh.id, outcome === 'sent' ? 'sent' : 'dropped', outcome)
  }
}
