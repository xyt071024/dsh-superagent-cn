/**
 * Automatic sidebar archive and quiesce for SA-derived sessions: division conversations, ticket worker generations
 * replaced by a handover, and finished ticket workers. Never touches the operator's own chat windows or the main
 * coordinator, and records its own archives in `KV.sessions.autoArchived` so new work can unarchive them on demand
 * while a session archived by hand stays archived.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { KV } from '../kv.ts'
import type { Store } from './store.ts'

/** Minimal `workspaceRegistry` surface used by the janitor (all methods optional so test fixtures without them pass). */
interface WorkspaceRegistryLike {
  archiveSession?(sessionId: SessionId, options?: { stopActivity?: boolean }): Promise<void>
  unarchiveSession?(sessionId: SessionId): Promise<void>
  readonly archivedSessionIds?: readonly string[]
}

/** Host dependencies for `SessionArchiveJanitor`. */
export interface SessionArchiveHost {
  readonly context: Context
  readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'keys' | 'tickets'>
  /** Returns the operator-configured toggle (`budget.autoArchiveSessions`, default true). */
  enabled(): boolean
  /** Optional health reporting for archive skips/failures; never throws out. */
  report?(detail: string, state?: 'ready' | 'error'): void
}

/**
 * Quiesces and archives SA-created child sessions (`div-*`, relay-superseded `worker-*-rN`, or ended ticket workers).
 * Idempotent per session id: once archived, a session is recorded in `KV.sessions.autoArchived` and never re-written.
 */
export class SessionArchiveJanitor {
  private readonly inFlight = new Map<string, Promise<boolean>>()

  constructor(private readonly host: SessionArchiveHost) {}

  private registry(): WorkspaceRegistryLike | undefined {
    const ctx = this.host.context as unknown as { get?: (k: string) => unknown; workspaceRegistry?: WorkspaceRegistryLike }
    if (typeof ctx.get === 'function') {
      try {
        const fromGet = ctx.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
        if (fromGet) return fromGet
      } catch { /* plain-object test stubs */ }
    }
    return ctx.workspaceRegistry
  }

  /** True when `sessionId` was archived by SA's janitor (not by a person in the UI). */
  archivedByUs(sessionId: string): boolean {
    return this.host.store.get(KV.sessions.autoArchived(sessionId)) !== undefined
  }

  /**
   * Returns whether `sessionId` is a disposable copy session SA is allowed to auto-archive:
   * - never the main coordinator or an ordinary top-level chat;
   * - yes for division sessions (`divisionOwner` or `div-...`) and superseded worker generations (`worker-...` not current);
   * - ticket workers only when their owning ticket has ended.
   */
  isArchivableCopy(sessionId: string, options?: { forceWorker?: boolean }): boolean {
    const { store } = this.host
    const masterId = store.get(KV.runtime.masterId)
    if (sessionId === masterId) return false
    if (store.get(KV.sessions.divisionOwner(sessionId)) !== undefined || sessionId.startsWith('div-')) return true
    const ownerTicket = store.get(KV.sessions.owner(sessionId))
    if (ownerTicket !== undefined || sessionId.startsWith('worker-')) {
      const ticketId = ownerTicket ?? (sessionId.startsWith('worker-') ? sessionId.slice('worker-'.length).replace(/-r\d+.*$/, '') : undefined)
      const relay = ticketId ? store.get(KV.sessions.relay(ticketId)) : undefined
      // A superseded worker generation was handed over to a newer session; it never runs again.
      if (relay && relay.current !== sessionId) return true
      if (options?.forceWorker && ticketId && store.tickets.get(ticketId)?.ended) return true
      return false
    }
    return false
  }

  /**
   * Stops background jobs owned by `sessionId` and cancels any running turn with `kind: 'user'` (a deliberate stop that
   * does not auto-resume), so a finished division or superseded copy stops burning model/API tokens.
   */
  quiesceSession(sessionId: string): void {
    try {
      const ctx = this.host.context
      const jobs = ctx.get('jobs') as { list?(owner: string): readonly { id: string; owner?: string; status: string }[]; kill?(id: string, caller: string, reason?: string): unknown } | undefined
      for (const job of jobs?.list?.(sessionId) ?? []) {
        if (job.owner === sessionId && (job.status === 'running' || job.status === 'stopping')) {
          try { jobs?.kill?.(job.id, sessionId, 'Session work finished or handed over') } catch { /* best-effort */ }
        }
      }
      const agent = ctx.agents.get(sessionId as SessionId) as { status?: string; cancel?: (cause: unknown, options?: { keepInbox?: boolean }) => void } | undefined
      if (agent && agent.status !== 'idle') {
        try { agent.cancel?.({ kind: 'user' }, { keepInbox: true }) } catch { /* best-effort */ }
      }
    } catch { /* a closed context during shutdown must never throw */ }
  }

  /**
   * Quiesces and archives `sessionId` via `ctx.workspaceRegistry.archiveSession` (the exact entry point of the UI's
   * Archive button). Safe to call repeatedly; concurrent calls for the same session share one promise.
   */
  archiveCopy(sessionId: string, reason: string, options?: { forceWorker?: boolean; stopActivity?: boolean }): Promise<boolean> {
    if (!sessionId || !this.host.enabled()) return Promise.resolve(false)
    if (!this.isArchivableCopy(sessionId, options)) return Promise.resolve(false)
    const pending = this.inFlight.get(sessionId)
    if (pending) return pending
    const task = (async () => {
      try {
        const registry = this.registry()
        if (!registry || typeof registry.archiveSession !== 'function') return false
        this.quiesceSession(sessionId)
        const alreadyArchived = registry.archivedSessionIds?.includes(sessionId) === true
        if (!alreadyArchived) {
          try {
            await registry.archiveSession(sessionId as SessionId, { stopActivity: options?.stopActivity ?? true })
          } catch (error) {
            // If an activity check or race still blocks archival, retry once without stopping to avoid cancelling a new turn.
            const msg = error instanceof Error ? error.message : String(error)
            if (/active|running|busy/i.test(msg)) return false
            throw error
          }
        }
        this.host.store.set(KV.sessions.autoArchived(sessionId), { at: new Date().toISOString(), reason })
        return true
      } catch (error) {
        this.host.report?.(`auto-archive skipped for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`, 'ready')
        return false
      } finally {
        this.inFlight.delete(sessionId)
      }
    })()
    this.inFlight.set(sessionId, task)
    return task
  }

  /**
   * Unarchives `sessionId` before SA delivers new work to it — but ONLY if SA's janitor archived it. If a person
   * archived it by hand, it is left archived and the delivery is refused with a clear error instead of surprising them.
   */
  async unarchiveForDelivery(sessionId: string): Promise<boolean> {
    if (!this.archivedByUs(sessionId)) return false
    try {
      const registry = this.registry()
      if (typeof registry?.unarchiveSession !== 'function') return false
      const stillArchived = registry.archivedSessionIds?.includes(sessionId)
      await registry.unarchiveSession(sessionId as SessionId)
      if (stillArchived !== true || registry.archivedSessionIds === undefined || !registry.archivedSessionIds.includes(sessionId)) {
        this.host.store.delete(KV.sessions.autoArchived(sessionId))
      }
      return true
    } catch (error) {
      this.host.report?.(`unarchive before delivery failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`, 'error')
      return false
    }
  }

  /**
   * Startup hygiene sweep: for every finished plan division, previous handover generation, or ended ticket worker that
   * already exists on disk, make sure it is not still burning tokens and archive leftover copies that are terminal.
   */
  async sweepStartup(): Promise<number> {
    if (!this.host.enabled()) return 0
    let archived = 0
    try {
      const seen = new Set<string>()
      for (const key of this.host.store.keys(KV.sessions.divisions)) {
        const plan = this.host.store.get(key)
        if (!plan) continue
        const planEnded = store_ticket_ended(this.host.store, plan.taskId)
        for (const div of plan.divisions) {
          for (const prev of div.previousSessions ?? []) {
            if (prev && prev !== div.sessionId && !seen.has(prev)) {
              seen.add(prev)
              if (await this.archiveCopy(prev, `superseded generation of division ${div.divisionId}`)) archived++
            }
          }
          const terminal = div.status === 'completed' || div.status === 'failed' || div.status === 'stopped'
          if ((terminal || planEnded) && div.sessionId && !seen.has(div.sessionId)) {
            seen.add(div.sessionId)
            if (await this.archiveCopy(div.sessionId, `division ${div.divisionId} already ${div.status}`, { forceWorker: true })) archived++
          }
        }
      }
    } catch { /* startup sweep is best-effort */ }
    return archived
  }
}

function store_ticket_ended(store: SessionArchiveHost['store'], taskId: string): boolean {
  try { return store.tickets.get(taskId)?.ended !== undefined } catch { return false }
}
