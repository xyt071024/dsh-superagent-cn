/**
 * Self-inspection for the orchestrator: what this installation is, what it is missing, and what it has been doing.
 *
 * An agent that cannot see its own state cannot improve it. Every other tool here acts on a person's work; these act on
 * the installation itself, which is what letting it improve itself requires.
 */
import { z } from 'zod'
import { existsSync } from 'node:fs'
import { KV } from '../kv.ts'
import type { Settings } from '../policy.ts'
import type { Store } from './store.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import { assessOneBotInbound } from '../sources/qq.ts'
import { sourceHealth, type HealthMap } from './views/sources.ts'
import type { RuntimeVersionInfo } from './version-info.ts'

/** One thing the installation lacks, stated as the concrete next action rather than a category of problem. */
export interface Gap { code: string; detail: string; fix: string }

/** Counts over a stated window, so a number always means the same thing. */
export interface Activity {
  days: number
  tickets: number
  open: number
  ended: number
  waiting: number
}

/**
 * Compares what this installation is against what a working one needs.
 *
 * Every gap names the one action that closes it. "The mail Source is unconfigured" leaves the reader to work out what to
 * do, and that is the failure this function exists to avoid.
 */
export function inspect(settings: Settings, sources: Pick<SourceRegistry, 'instances'> & Partial<Pick<SourceRegistry, 'kind'>>, health: HealthMap, store: Store,
  days = 7, version?: RuntimeVersionInfo): { gaps: Gap[]; activity: Activity; sources: { id: string; kind: string; enabled: boolean; state: string }[] } {
  const gaps: Gap[] = []
  if (version?.reloadRequired) {
    gaps.push({
      code: 'reloadRequired',
      detail: `Loaded plugin is ${version.loaded} on profile ${version.profileName ?? '(unknown)'}, while ${version.installed} is installed on disk.`,
      fix: 'Reload or restart the current DSH profile so the newly installed plugin version takes effect.',
    })
  }
  const instances = sources.instances(settings)
  const details = new Map<string, HealthMap[string] | undefined>()
  const list = instances.map(instance => {
    const resolved = typeof sources.kind === 'function'
      ? sourceHealth(sources as SourceRegistry, instance, health).health[0]
      : health[instance.id]
    const entry = resolved ?? health[instance.id]
    details.set(instance.id, entry)
    return { id: instance.id, kind: instance.kind, enabled: instance.enabled, state: entry?.state ?? 'unknown' }
  })
  if (!list.some(source => source.enabled && source.state === 'ready')) {
    gaps.push({ code: 'noLiveSource', detail: 'No Source is receiving anything, so no work can arrive.',
      fix: 'Open Settings → Sources and finish the account fields of one Source; it reports 运行中 once a poll succeeds.' })
  }
  /** True when an optional Source was never explicitly saved by the operator and only sits on factory defaults. */
  const neverConfigured = (source: { id: string; kind: string }): boolean => {
    if (typeof store.get !== 'function' || store.get(KV.settings.block(`source:${source.id}`)) !== undefined) return false
    const cfg = instances.find(i => i.id === source.id)?.config ?? {}
    const code = details.get(source.id)?.code
    if (source.kind === 'feishu') return !String(cfg.cli ?? '').trim() && (code === undefined || code === 'feishuCliUnset')
    if (source.kind === 'mail') return !String(cfg.address ?? '').trim() && (code === undefined || code === 'mailMissingAddress')
    return false
  }
  // `unknown` means the Source registered but has not reported yet — it is starting, not broken, so it gets no gap of its
  // own beyond the no-live-source one, which already covers an installation where nothing has come up.
  for (const source of list.filter(entry => entry.enabled && (entry.state === 'paused' || entry.state === 'error'))) {
    if (source.state === 'paused' && neverConfigured(source)) continue
    gaps.push({ code: `source_${source.state}`, detail: `${source.id} is ${source.state}: ${details.get(source.id)?.detail || 'no detail'}`,
      fix: source.state === 'paused'
        ? `Open Settings → Sources → ${source.id} and supply what it is waiting for.`
        : `Open Settings → Sources → ${source.id}: its last poll failed, and the detail above names why.` })
  }
  // 检查已就绪的 OneBot 来源是否存在“网关登录正常但入站消息停滞（能发不能收）”隐患。
  const allStats = typeof store.read?.triggerStats === 'function' ? store.read.triggerStats('') : {}
  for (const instance of instances.filter(entry => entry.enabled && ['qq', 'wechat', 'wecom'].includes(entry.kind))) {
    const state = list.find(item => item.id === instance.id)?.state
    if (state !== 'ready') continue
    const inbound = typeof store.get === 'function' ? store.get(KV.qq.inbound(instance.id)) : undefined
    const statsLastAt = allStats[instance.id]?.lastAt || undefined
    if (!inbound && !statsLastAt) continue
    const check = assessOneBotInbound(
      {
        privateMessages: typeof instance.config.privateMessages === 'boolean' ? instance.config.privateMessages : true,
        eventEndpoint: typeof instance.config.eventEndpoint === 'string' ? instance.config.eventEndpoint : '',
      },
      inbound,
      statsLastAt,
    )
    if (check.state === 'stale' || check.state === 'failed' || check.state === 'missing') {
      const lastSummary = check.lastIncomingAt ? `lastIncomingAt=${check.lastIncomingAt}` : 'no incoming messages recorded'
      const privatePart = check.lastPrivateAt ? `, lastPrivateAt=${check.lastPrivateAt}` : ''
      gaps.push({
        code: check.reason === 'privateEventEndpointUnset' ? 'onebotPrivateEventUnset' : 'onebotInboundStale',
        detail: `${instance.id} gateway login succeeded, but inbound health is ${check.state} (${check.reason ?? 'unknown'}; ${lastSummary}${privatePart}).`,
        fix: check.reason === 'privateEventEndpointUnset'
          ? `Open Settings → Sources → ${instance.id} and configure the forward WebSocket eventEndpoint, or disable privateMessages if only group polling is used.`
          : `Send a real test message to ${instance.id} and inspect the OneBot bridge event push / client hook logs; outbound send working does not guarantee inbound delivery.`,
      })
    }
  }
  // A Source that is installed but has no instance never receives: the registry lists it, the poller does not run it.
  if (!instances.length) {
    gaps.push({ code: 'noSource', detail: 'No Source is installed, so the Orchestrator has nothing to listen to.',
      fix: 'Enable a Source in the bundle configuration, then give it an account in Settings → Sources.' })
  }
  if (!Object.values(settings.policy.sources).some(part => part.allowed.length)) {
    gaps.push({ code: 'emptyAllowList', detail: 'Every Source list is empty, so nothing becomes an explicit request.',
      fix: 'Open Settings → Sources and add your own account to the list of the Source you use.' })
  }
  if (settings.eval.mode === 'observe') {
    gaps.push({ code: 'observeOnly', detail: 'Assessments are recorded but never accepted, so the agent accepts no work on its own.',
      fix: 'Open Settings → Eval and choose 自动 once the rules describe what you want accepted.' })
  }

  const since = Date.now() - days * 86_400_000
  const tickets = store.tickets.list()
  return {
    gaps,
    activity: {
      days,
      tickets: tickets.length,
      open: tickets.filter(ticket => !ticket.ended).length,
      ended: tickets.filter(ticket => !!ticket.ended && Date.parse(ticket.ended.at) >= since).length,
      waiting: tickets.filter(ticket => !!ticket.attention).length,
    },
    sources: list,
  }
}

/**
 * Code-side hygiene an agent can check without a compiler: which open tickets name a directory that no longer exists.
 * The build and the test run belong to the operator's toolchain, so this names what to run rather than running it.
 */
export function hygiene(store: Store): { open: number; missing: string[] } {
  const open = store.tickets.open()
  const missing = open.flatMap(ticket => {
    const directory = ticket.execution?.directory
    return directory && !existsSync(directory) ? [`${ticket.id} → ${directory}`] : []
  })
  return { open: open.length, missing }
}

export const InspectSchema = z.object({ days: z.number().int().min(1).max(90).optional() }).strict()
export type InspectInput = z.infer<typeof InspectSchema>
