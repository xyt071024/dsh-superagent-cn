/** Source status view: health, 24-hour trigger counts, and recently filtered or dropped messages per Source instance. */
import { threadKey } from '../../core/index.ts'
import type { Deployment } from '../../deployment.ts'
import type { Health } from '../../sources/host.ts'
import type { SourceInstance } from '../../sources/kind.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import type { SetupProblem } from '../../setup.ts'
import { guideOf, type SourceSetup } from '../../setup-guides.ts'
import { dayAgo, snapshot, type ViewHost } from './records.ts'
import { preview } from './text.ts'

export type HealthMap = Record<string, Health>
/** Resolves health entries for a Source instance, treating stale `sourceOff` entries on an enabled Source as `starting`. */
export function sourceHealth(sources: SourceRegistry, instance: SourceInstance, health: HealthMap) {
  const kind = sources.kind(instance.kind)
  const starting: Health = { state: 'starting', detail: '' }
  const names = kind?.health ?? []
  const parts = names.map(name => {
    // Suffixed instances read `<name>:<instanceId>` when present, falling back to `<name>` only for the bare instance.
    const scopedKey = `${name}:${instance.id}`
    const entry = instance.id !== (kind?.kind ?? instance.kind) && scopedKey in health ? health[scopedKey] : health[name]
    return { name, ...(!entry || (instance.enabled && entry.code === 'sourceOff') ? starting : entry) }
  })
  return { id: instance.id, title: kind?.title ?? { zh: instance.id, en: instance.id }, health: parts }
}
export interface SetupState {
  /** Resolved deployment facts; undefined while waiting for initial setup. */
  deployment?: Deployment | undefined
  /** Setup failure that stops all Sources. */
  problem?: SetupProblem | undefined
  /** Feishu bot check failure that pauses only the Feishu Source. */
  feishuProblem?: SetupProblem | undefined
}
export const problemOf = (id: string, setup: SetupState) => id === 'github' ? (setup.problem ?? setup.feishuProblem) : setup.feishuProblem?.place === id ? setup.feishuProblem : undefined
/** Source lifecycle state in priority order: missing kind, disabled, setup/part error, blocked on global setup, starting, paused, or ready. */
export type SourceState = 'missing' | 'off' | 'error' | 'setup' | 'starting' | 'paused' | 'ready'
function sourceState(instance: SourceInstance & { installed: boolean }, parts: { state: string }[], setup: SetupState): SourceState {
  if (!instance.installed) return 'missing'
  if (!instance.enabled) return 'off'
  if (instance.id === 'github' && setup.problem) return 'setup'
  if (problemOf(instance.id, setup) || parts.some(part => part.state === 'error')) return 'error'
  if (instance.id === 'github' && setup.problem) return 'setup'
  if (parts.some(part => part.state === 'starting')) return 'starting'
  return parts.some(part => part.state === 'paused') ? 'paused' : 'ready'
}
export function sourcesStatus(host: ViewHost, health: HealthMap, setup: SetupState) {
  const { store, sources } = host
  const view = snapshot(host)
  const since = dayAgo()
  const stats = store.read.triggerStats(since)
  const filtered = (source: string) => store.read.triggers({ source, filtered: true }, 0, 5).items.filter(trigger => trigger.at >= since)
    .map(trigger => ({ id: trigger.id, at: trigger.at, actor: view.actor(trigger.actor, trigger.human), preview: preview(trigger.text, 120),
      reason: store.triggers.disposition(trigger.id)?.filtered }))
  const dropped = droppedReplies(host)
  return sources.instances().map(instance => {
    const { health: parts, ...named } = sourceHealth(sources, instance, health)
    const problem = problemOf(instance.id, setup)
    const guide = guideOf(instance.kind)
    const ready = sourceState(instance, parts, setup) === 'ready'
    // The guide ships with the Source so the panel can walk a person through it instead of only naming what is missing.
    // `missing` is what the deployment check actually found, mapped onto the guide's steps; a ready Source has none, and a
    // Source whose guide lists nothing is simply configured elsewhere.
    return { ...named, installed: instance.installed, enabled: instance.enabled, state: sourceState(instance, parts, setup), health: parts,
      ...problem ? { problem } : {},
      ...guide ? { guide: { purpose: guide.purpose, steps: guide.steps.map(step => ({ ...step,
        status: setupStepStatus(instance, step.key, setup) })), ready, missing: missingSteps(guide, instance, problem, ready) } } : {},
      stats: stats[instance.id] ?? { received: 0, filtered: 0, lastAt: '' }, filtered: filtered(instance.id),
      dropped: dropped.filter(item => item.channel.source === instance.id) }
  })
}
/** Only claim a fact this process can observe. Never include configuration values (which may contain secrets). */
export function setupStepStatus(instance: SourceInstance, step: string, setup: SetupState): 'configured' | 'needs_input' | 'verified' | 'not_checked' {
  const config = instance.config
  const field = (name: string) => typeof config[name] === 'string' && !!(config[name] as string).trim() ? 'configured' : 'needs_input'
  if (instance.kind === 'mail') {
    if (step === 'secret') return field('secret')
    if (step === 'address') return field('address')
  }
  if (['qq', 'wechat', 'wecom'].includes(instance.kind) && step === 'endpoint') return field('endpoint')
  if (instance.kind === 'qqbot' && step === 'credentials')
    return config.appId && config.appSecret ? 'configured' : 'needs_input'
  if (instance.kind === 'github' && step === 'repo') return setup.deployment?.repository ? 'verified' : field('repository')
  if (instance.kind === 'feishu' && step === 'app') {
    if (setup.deployment?.feishu) return 'verified'
    const code = setup.feishuProblem?.code
    return code === 'feishuNotConfigured' || code === 'feishuNoApp' || code === 'feishuBotNotReady' ? 'needs_input' : 'not_checked'
  }
  if (instance.kind === 'feishu' && step === 'cli') return setup.deployment?.feishu ? 'verified' : field('cli')
  return 'not_checked'
}
export type SourceStatusView = ReturnType<typeof sourcesStatus>[number]
/** Replies dropped in the last 24 hours, enriched with their associated ticket and thread. */
export function droppedReplies({ store, links }: Pick<ViewHost, 'store' | 'links'>) {
  // Fetch the exact 24-hour dropped count so this list's length matches the overview's `dropped` metric.
  return store.read.droppedReplies(store.read.droppedSince(dayAgo())).map(item => {
    const ticket = item.ticketId ? store.tickets.get(item.ticketId) : undefined
    const { triggerId } = links(item.channel)
    const home = triggerId ? store.triggers.get(triggerId)?.threads[0] : undefined
    const thread = home ? threadKey(home) : store.threads.get(item.channel.thread) ? item.channel.thread : undefined
    return { id: item.id, kind: item.kind, channel: item.channel, preview: preview(item.text), dropped: item.dropped,
      ...ticket ? { ticket: { id: ticket.id, title: ticket.title } } : {}, ...thread ? { thread } : {} }
  })
}

/**
 * Which of a guide's steps are still outstanding for this instance.
 *
 * A ready Source has none. Otherwise the answer starts from what the deployment check reported: a `SetupProblem` carries
 * the place it belongs to, and the guide's steps for that place are the ones left. When the check said nothing — the common
 * case, because QQ and mail have no account to probe — the steps that cannot be confirmed without one are named instead, so
 * the panel never shows an empty checklist next to a Source that plainly is not working.
 */
function missingSteps(guide: SourceSetup, instance: SourceInstance, problem: SetupProblem | undefined, ready: boolean): string[] {
  if (ready) return []
  const checkable = guide.steps.filter(step => step.done).map(step => step.key)
  if (!problem) return instance.enabled ? checkable : []
  // A problem names the place it belongs to; every step gated on a check is outstanding until that check passes.
  return checkable
}
