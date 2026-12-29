/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/**
 * Reasoning levels this plugin never sends, however an adapter names them.
 *
 * Adapter metadata is ordered from least to greatest and its identifiers are opaque, so "the last one" used to mean the
 * strongest level a model offers, which for several providers is a level above `high`. An automatic choice now stops at
 * `high`; a stronger level is only ever sent when a person configured it, and even then it is capped to `high` when the
 * model offers it.
 */
const ABOVE_HIGH = new Set(['max', 'maximum', 'xhigh', 'x-high', 'extra-high', 'extrahigh', 'ultra', 'very-high', 'veryhigh'])
/** The strongest level an automatic choice may reach. */
const MAX_EFFORT = 'high'

interface Effort { id: string }

/** Reads the levels a model supports, or `undefined` when the provider cannot say; a provider that answers with none is an empty list. */
async function supportedEfforts(ctx: Context, model: RoleModel): Promise<readonly Effort[] | undefined> {
  try {
    const info = await ctx.llm.resolveModelInfo(model.provider, model.model, AbortSignal.timeout(3000))
    return info.reasoning?.efforts ?? []
  } catch { return undefined /* Capability lookup is optional; the provider's own default then applies. */ }
}

/** The levels an automatic choice may pick from: everything the adapter lists, minus the ones above `high`. */
function automaticChoices(supported: readonly Effort[] | undefined, hard: boolean): string | undefined {
  const allowed = (supported ?? []).filter(effort => !ABOVE_HIGH.has(effort.id.toLowerCase()))
  if (!allowed.length) return undefined
  // Hard work gets `high` (capped at high); ordinary work prefers `low` for speed and falls back to `medium`.
  const wanted = hard ? ['high', 'medium'] : ['low', 'medium']
  for (const target of wanted) {
    const found = allowed.find(effort => effort.id.toLowerCase() === target)
    if (found) return found.id
  }
  return (hard ? allowed.at(-1) : allowed[0])?.id
}

/** Caps a configured level to `high` when it names a stronger one; a model without `high` then takes no level at all. */
function capped(effort: string, supported: readonly Effort[] | undefined): string | undefined {
  if (!ABOVE_HIGH.has(effort.toLowerCase())) return effort
  if (supported === undefined) return MAX_EFFORT
  return supported.some(item => item.id === MAX_EFFORT) ? MAX_EFFORT : undefined
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel, autoHard?: boolean): Promise<ModelSelection> {
  const config = { provider: model.provider, model: model.model }
  const supported = await supportedEfforts(ctx, model)
  const explicit = model.reasoningEffort
  // A model that reports no reasoning levels cannot take the field at all: sending one fails every launch with an
  // unsupported-effort error, so the field is left out instead of failing the session.
  const takesEffort = supported === undefined || supported.length > 0
  let effort = explicit ? (takesEffort ? capped(explicit, supported) : undefined) : undefined
  const automatic = !explicit && autoHard !== undefined
  if (automatic) effort = automaticChoices(supported, autoHard === true)
  let value
  try {
    value = await ctx.llm.resolveCallConfig({ ...config, ...(effort ? { reasoningEffort: ReasoningEffortId(effort) } : {}) })
  } catch (error) {
    // A dynamic provider may change its capability list between the two queries.
    // Only automatic choices may fall back; explicitly configured effort must be honored or rejected.
    if (explicit || !effort || !automatic) throw error
    value = await ctx.llm.resolveCallConfig(config)
  }
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null, overrideInherited = false, autoHard?: boolean): Promise<void> {
  if (!model) return
  if (overrideInherited && agent.session.inheritedEventCount > 0) {
    // A fork may inherit its parent's selection; only the child's own selection or request makes its route durable.
    if (agent.session.snapshotEvents(agent.session.inheritedEventCount).some(event => event.type === 'model/selection' || event.type === 'request/header')) return
  } else if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model, autoHard)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
