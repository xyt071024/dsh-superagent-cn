/** Registry of installed Source kinds, their configured instances, and the Engine's SourceScope implementation. */
import type { ChannelRef, OutboundMessage, ScopeResult, SourceScope, Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { HealthBoard, type HealthEntry } from '../infra/health.ts'
import { AdmissionTableSchema, type Settings } from '../policy.ts'
import type { ChannelLink, ChannelLinks, SourceInstance, SourceKind, TriggerContext, VariableSpec } from './kind.ts'


/**
 * Manages registered SourceKind plugins, validates their instance and policy configurations, and implements SourceScope for the Engine.
 * Claims each registered kind's health entries on HealthBoard and mediates access to source channels, links, environment variables, and thread context readers for Runtime, Settings, Outbox, and MasterAssessor.
 */
export class SourceRegistry implements SourceScope {
  private readonly kinds = new Map<string, SourceKind>()
  private readonly health = new Map<string, HealthEntry>()
  /** Per-instance health entries for suffixed instances (`qq:qq-work`), keyed by `<healthName>:<instanceId>`. */
  private readonly instanceHealth = new Map<string, { kind: string; entry: HealthEntry }>()
  constructor(private readonly settings: () => Settings, private readonly board: Pick<HealthBoard, 'claim'> = new HealthBoard(),
    private readonly registered: (kind: SourceKind) => () => void = () => () => {}) {}

  /** Registers a SourceKind, claims its health entries on HealthBoard (rejecting `sync:` prefixes owned by Settings), and returns an unregister disposer. */
  register<C extends Record<string, unknown>>(kind: SourceKind<C>): () => void {
    if (this.kinds.has(kind.kind)) throw new Error(`Source kind already registered: ${kind.kind}`)
    const refused = (name: string) => new Error(`Source kind ${kind.kind} declares the health entry ${name}, which another part reports`)
    const synced = kind.health.find(name => name.startsWith('sync:'))
    if (synced) throw refused(synced)
    const entries = new Map<string, HealthEntry>()
    const release = () => { for (const [name, entry] of entries) { entry.release(); this.health.delete(name) } }
    for (const name of kind.health) {
      try { entries.set(name, this.board.claim(name, { state: 'starting', detail: '' })) }
      catch { release(); throw refused(name) }
    }
    for (const [name, entry] of entries) this.health.set(name, entry)
    this.kinds.set(kind.kind, kind as unknown as SourceKind)
    const unregistered = this.registered(kind as unknown as SourceKind)
    return () => {
      this.kinds.delete(kind.kind)
      for (const [key, item] of [...this.instanceHealth]) {
        if (item.kind === kind.kind) { item.entry.release(); this.instanceHealth.delete(key) }
      }
      release(); unregistered()
    }
  }
  /**
   * Returns the active health entries for `names`. A Source context writes through the entries it received when built,
   * so reports sent after that registration ended do nothing even if the kind registers again.
   */
  healthEntries(names: readonly string[]): Map<string, HealthEntry> {
    return new Map(names.flatMap(name => { const entry = this.health.get(name); return entry ? [[name, entry] as const] : [] }))
  }
  /**
   * The kind an instance id belongs to.
   *
   * A second account is stored as `<kind>-<suffix>` (`qq-work`, `qq-wx`), so an id is looked up whole first and then by its
   * longest registered prefix: `qq-work-wx` is still `qq`. The prefix has to be one that is actually registered, which is
   * what keeps `ghost-work` from inventing a kind that does not exist.
   */
  kind(id: string): SourceKind | undefined {
    const exact = this.kinds.get(id)
    if (exact) return exact
    const candidate = [...this.kinds.keys()].filter(kind => id.startsWith(`${kind}-`))
      .sort((a, b) => b.length - a.length)[0]
    return candidate === undefined ? undefined : this.kinds.get(candidate)
  }
  /**
   * Every instance, ordered by ID: the stored ones first when a kind has any, otherwise that kind's bare instance.
   *
   * A stored key is either a bare kind (`qq`) or a kind with an account suffix (`qq-work`). When suffixes exist the bare
   * one is *not* listed as well — it has no configuration of its own, so showing it would offer a second QQ account nobody
   * set up. A kind with no stored key at all still appears, bare, so a fresh install can configure it.
   */
  instances(settings = this.settings()): (SourceInstance & { installed: boolean })[] {
    const stored = Object.entries(settings.sources)
    const resolved = stored.map(([id, saved]) => {
      const kind = this.kind(id)
      return kind
        ? { ...this.resolve(kind, saved, id), installed: true }
        : { id, kind: id, enabled: saved.enabled, config: saved.config, installed: false }
    })
    // A kind that has no stored key yet is offered once, bare.
    const configured = new Set(resolved.filter(instance => instance.installed).map(instance => instance.kind))
    const bare = [...this.kinds.values()].filter(kind => !configured.has(kind.kind))
      .map(kind => ({ ...this.resolve(kind, settings.sources[kind.kind]), installed: true }))
    const all = [...resolved, ...bare].sort((a, b) => a.id.localeCompare(b.id))
    // Claim per-instance health entries for suffixed instances so their pollers never share or overwrite bare health.
    for (const instance of all) if (instance.installed && instance.id !== instance.kind) this.ensureInstanceHealth(instance.id, instance.kind)
    return all
  }
  /** Lazily claims and returns the health entry `<healthName>:<instanceId>` for a suffixed instance of a registered kind. */
  instanceHealthEntry(kindName: string, instanceId: string): HealthEntry | undefined {
    return this.ensureInstanceHealth(instanceId, kindName)
  }
  private ensureInstanceHealth(instanceId: string, kindName: string): HealthEntry | undefined {
    const kind = this.kind(kindName)
    if (!kind || instanceId === kind.kind) return undefined
    const entryName = `${kind.health[0] ?? kind.kind}:${instanceId}`
    const existing = this.instanceHealth.get(entryName)
    if (existing) return existing.entry
    try {
      const entry = this.board.claim(entryName, { state: 'starting', detail: '' })
      this.instanceHealth.set(entryName, { kind: kind.kind, entry })
      return entry
    } catch { return undefined }
  }
  instance<C extends Record<string, unknown>>(id: string, settings = this.settings()): SourceInstance<C> | undefined {
    const kind = this.kind(id)
    return kind ? this.resolve(kind, settings.sources[id], id) as SourceInstance<C> : undefined
  }
  validate(id: string, value: { enabled: boolean; config: unknown }): { enabled: boolean; config: Record<string, unknown> } {
    // `this.kind` rather than the map, so a second account (`qq-work`) is validated against the `qq` schema.
    const kind = this.kind(id)
    if (!kind) throw new Error(`Source kind not installed: ${id}`)
    return { enabled: value.enabled, config: kind.schema.parse(value.config) }
  }
  /** Validates each Source's part of a submitted Policy against its kind; policy parts for uninstalled Source kinds are kept as stored. */
  validatePolicy(parts: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown> & { allowed: { id: string; name?: string }[] }> {
    return Object.fromEntries(Object.entries(parts).map(([id, part]) => {
      const policy = this.kind(id)?.policy
      // `admission` is validated by the Policy's own schema (shared across all kinds), while the kind validates the rest of its part.
      const { admission, ...rest } = part
      return [id, policy ? { ...policy.schema.parse(rest), admission: AdmissionTableSchema.parse(admission ?? {}) } : part as Record<string, unknown> & { allowed: { id: string; name?: string }[] }]
    }))
  }
  policyPart(id: string, settings = this.settings()) {
    const kind = this.kind(id)
    const policy = kind?.policy
    if (!policy) return undefined
    const stored = settings.policy.sources[id]
    const { admission, ...rest } = stored ?? {}
    const parsed = policy.schema.safeParse(rest)
    const admissionValue = admission ?? (id !== kind.kind ? settings.policy.sources[kind.kind]?.admission : undefined)
    return { ...parsed.success ? parsed.data : policy.schema.parse({}), admission: AdmissionTableSchema.safeParse(admissionValue ?? {}).data ?? {} }
  }
  channelAllowed(channel: { source: string; address: Record<string, string> }, settings = this.settings()): boolean {
    const kind = this.kind(channel.source)
    if (!kind) return false
    const instance = this.resolve(kind, settings.sources[channel.source], channel.source)
    return instance.enabled && (kind.channel?.allowed?.(channel.address, instance.config) ?? true)
  }
  /** Environment variable declarations for every installed kind, whether enabled or disabled. */
  declarations(): { kind: string; variables: readonly VariableSpec[] }[] {
    return [...this.kinds.values()].sort((a, b) => a.kind.localeCompare(b.kind)).flatMap(kind => kind.environment ? [{ kind: kind.kind, variables: kind.environment.variables }] : [])
  }
  environments(settings = this.settings()) {
    return [...this.kinds.values()].sort((a, b) => a.kind.localeCompare(b.kind)).flatMap(kind => {
      const instance = this.resolve(kind, settings.sources[kind.kind])
      return kind.environment && instance.enabled ? [{ kind, environment: kind.environment, config: instance.config }] : []
    })
  }
  /**
   * Sends a message idempotently through its Channel's kind; returns `'waiting'` while the kind is not installed, or
   * `'gone'` when the target (or a kind without channels) can never receive it.
   */
  async send(message: OutboundMessage, commands: Commands): Promise<'sent' | 'gone' | 'waiting'> {
    const kind = this.kind(message.channel.source)
    if (!kind) return 'waiting'
    // Resolve both the kind (via prefix for suffixed instances like `qq-work`) and that exact instance's config, so a
    // reply from a second QQ account reaches that account's endpoint and token instead of never matching a kind.
    const instance = this.instanceById(message.channel.source)
    const config = instance?.config ?? this.resolve(kind, this.settings().sources[message.channel.source] ?? this.settings().sources[kind.kind], message.channel.source).config
    return kind.channel ? kind.channel.send({ commands, config }, message) : 'gone'
  }
  private instanceById(id: string): SourceInstance | undefined { return this.instance(id) }
  link(channel: ChannelRef, links: ChannelLinks): ChannelLink {
    const link = this.kind(channel.source)?.channel?.link(channel.address, links)
    return link ?? { url: '', label: { zh: channel.source, en: channel.source } }
  }
  find(query: string): { threads: string[]; terms: string[] } {
    const found = [...this.kinds.values()].flatMap(kind => kind.find ? [kind.find(query)] : [])
    return { threads: [...new Set(found.flatMap(item => item.threads))], terms: [...new Set(found.flatMap(item => item.terms))] }
  }
  repliesTo(trigger: Trigger): string | undefined { return this.kind(trigger.source)?.repliesTo?.(trigger) }
  threadContext(trigger: Trigger, settings = this.settings()): TriggerContext | undefined {
    const kind = this.kind(trigger.source)
    const context = kind?.threadContext
    if (!kind || !context) return undefined
    const { config } = this.resolve(kind, settings.sources[trigger.source] ?? settings.sources[kind.kind], trigger.source)
    return {
      messageId: context.messageId(trigger),
      read: (commands, part, cursor) => context.read(commands, trigger, part, cursor, config),
      images: text => context.images?.(text) ?? [],
      image: async (agent, commands, message, key, stateDir, signal) => {
        if (!context.image) throw new Error(`The ${kind.kind} Source has no images`)
        return context.image(agent, commands, trigger, message, key, stateDir, signal, config)
      },
    }
  }
  scope(input: { source: string; meta: Record<string, unknown> }, settings = this.settings()): ScopeResult {
    const kind = this.kind(input.source)
    const stored = settings.sources[input.source]
    // Without its kind plugin the stored scope cannot be evaluated, so a configured Source whose plugin is missing listens to nothing.
    if (!kind) return stored ? { listened: false, reason: 'source_not_installed' } : { listened: true, observed: false }
    const instance = this.resolve(kind, stored, input.source)
    if (!instance.enabled) return { listened: false, reason: 'source_disabled' }
    return kind.scope ? kind.scope({ meta: input.meta }, instance.config) : { listened: true, observed: false }
  }
  /** Falls back to schema defaults and disables the instance when stored configuration fails validation. */
  /**
   * Builds one instance from a kind and its stored configuration.
   *
   * `id` defaults to the kind name. It differs only for a second account of the same kind, stored under `qq-work` — the id
   * is what the operator sees and what every per-instance cursor is keyed by, so it has to be the stored key, not the kind.
   */
  private resolve(kind: SourceKind, stored: { enabled: boolean; config: Record<string, unknown> } | undefined,
    id: string = kind.kind): SourceInstance {
    const parsed = kind.schema.safeParse(stored?.config ?? {})
    return { id, kind: kind.kind, enabled: parsed.success && (stored?.enabled ?? kind.defaultEnabled ?? true), config: parsed.success ? parsed.data : kind.schema.parse({}) }
  }
}
