/** Main Session tools for routing triggers, assessing candidates, sending replies, and updating settings and prompts. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { UserError, followupOwners, key, reasonText, type Decision, type DecisionKind, type EngineForMainSession, type EngineForPeople }
  from '../../core/index.ts'
import { IM_WORDS, NOTE_WORDS, wordCount } from '../../infra/text.ts'
import { AssessmentSchema, EvalReadSchema, WorktreeNameSchema, type MasterAssessor } from '../assessment.ts'
import { ticketCard } from '../cards.ts'
import type { DivisionCoordinator } from '../divisions.ts'
import { PromptConfigSchema, savePrompts, type Prompts } from '../prompts.ts'
import { readResource, type MainResourceHost, type ResourceHost } from '../resources.ts'
import type { Sessions } from '../sessions.ts'
import type { Settings } from '../settings.ts'
import type { Store } from '../store.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

const RoutingNoteSchema = z.string().trim()
  .refine(text => wordCount(text) <= NOTE_WORDS, `Routing note must not exceed ${NOTE_WORDS} words (Chinese uses word segmentation). Shorten it; do not split it across deliveries.`)
  .describe(`Optional routing background or explicit human constraint, at most ${NOTE_WORDS} words. Never add implementation instructions or replace the original source.`)
export interface MainToolsHost {
  readonly context: Context
  readonly engine: Pick<EngineForMainSession, 'decide' | 'attach' | 'reply' | 'requestStatus' | 'note'> & EngineForPeople
  readonly store: Pick<Store, 'tickets' | 'triggers' | 'threads' | 'atomic' | 'replyStatus' | 'settings'>
  readonly prompts: Pick<Prompts, 'preview' | 'save'>
  readonly sessions: Pick<Sessions, 'status' | 'notify' | 'delivery' | 'modelRetry'> & Partial<Pick<Sessions, 'isChatCoordinator'>>
  readonly settings: Pick<Settings, 'view' | 'block' | 'save' | 'pause' | 'sync'>
  readonly assessor: Pick<MasterAssessor, 'context' | 'read' | 'decide'>
  readonly resources: ResourceHost
  readonly divisions?: DivisionCoordinator
  /** Schedules a pass to carry out work queued by an Engine command (such as an Eval or ticket resume). */
  requestPass(): void
  sendReplies(): Promise<void>
  /** Runs an Engine command initiated by the main Session without emitting self-notifications. */
  quietly<T>(run: () => T): T
}
/** Schedules an Engine pass to execute the recorded routing decision and formats the tool response. */
function routed(host: MainToolsHost, result: { decision?: DecisionKind; reason: string; ticketId?: string | undefined }) {
  host.requestPass()
  const ticket = result.ticketId ? host.store.tickets.get(result.ticketId) : undefined
  return { ...(result.decision ? { decision: result.decision } : {}), reason: result.reason,
    ...(ticket ? { ticket: ticketCard(ticket) } : {}) }
}
const fromDecision = (decision: Decision) => ({ decision: decision.kind, reason: reasonText(decision.reason), ticketId: decision.ticketId })
/**
 * One routing decision of `orchestrator_route`. The schema holds only its shape: each kind's fields are checked as its item
 * runs (`FIELDS`), so an item that lacks one, or whose value breaks a limit, is refused alone.
 */
const RouteItemSchema = z.object({
  kind: z.enum(['accept', 'attach', 'ignore', 'stop']),
  trigger_id: z.string().describe('The candidate card\'s trigger_id; deciding it decides its batch.'),
  ticket_id: z.string().nullish().describe('attach and stop: the ticket.'),
  title: z.string().nullish().describe('accept: a short label of at most 200 characters describing the original request; no added requirements or implementation advice.'),
  worktree_name: z.string().nullish().describe(`accept: ${WorktreeNameSchema.description ?? ''}`),
  acknowledgement: z.string().nullish().describe(`accept: one brief sentence of at most ${IM_WORDS} words naming the concrete change and intended result in the source language. It is posted as a reply to the original source on acceptance, so do not quote the source; quote an earlier proposal briefly only when the trigger merely confirms it and the sentence does not already state it. No generic I will handle it.`),
  note: z.string().nullish().describe(`accept and attach: ${RoutingNoteSchema.description ?? ''}`),
  reason: z.string().nullish().describe('ignore and stop: why, at most 500 characters; an ignore needs it.'),
}).strict()
type RouteItem = z.infer<typeof RouteItemSchema>
type Kind = RouteItem['kind']
type Field = Exclude<keyof RouteItem, 'kind' | 'trigger_id'>
/** Each field's check, the kinds whose items read it and those that need it; an item of another kind leaves it unread. */
const FIELDS: Record<Field, { check: z.ZodType; reads: readonly Kind[]; needs: readonly Kind[] }> = {
  ticket_id: { check: z.string(), reads: ['attach', 'stop'], needs: ['attach', 'stop'] },
  title: { check: z.string().max(200), reads: ['accept'], needs: ['accept'] },
  worktree_name: { check: WorktreeNameSchema, reads: ['accept'], needs: ['accept'] },
  acknowledgement: { check: AcknowledgementSchema, reads: ['accept'], needs: ['accept'] },
  note: { check: RoutingNoteSchema, reads: ['accept', 'attach'], needs: [] },
  reason: { check: z.string().max(500), reads: ['ignore', 'stop'], needs: ['ignore'] },
}
/** Why an item cannot run: a field its kind needs is missing, or one it reads breaks its limit. */
function invalid(item: RouteItem): string | undefined {
  for (const [field, { check, reads, needs }] of Object.entries(FIELDS) as [Field, typeof FIELDS[Field]][]) {
    const value = item[field]
    if (!reads.includes(item.kind)) continue
    if (value === undefined || value === null || value.trim() === '') {
      if (needs.includes(item.kind)) return `${item.kind} needs ${field}`
      continue
    }
    const checked = check.safeParse(value)
    if (!checked.success) return `${field}: ${checked.error.issues[0]?.message ?? 'invalid'}`
  }
  return undefined
}
type Routed = { decision?: DecisionKind; reason: string; ticketId?: string | undefined; triggerIds?: readonly string[] }
/**
 * Carry out one routing decision as its Engine command, in a transaction of its own. `decided` holds the Triggers that this
 * call's earlier items decided, with their batches.
 */
function route(host: MainToolsHost, item: RouteItem, decided: ReadonlyMap<string, string>): Routed | { refused: string } {
  const note = item.note ? { note: item.note } : {}
  // A Trigger an earlier item decided went with that item's Decision, also as a member of its batch.
  // A stop of it for another ticket is the Engine's to judge.
  const earlier = decided.get(item.trigger_id)
  if (earlier && item.kind === 'ignore') return { refused: `Decided in this call with ${earlier}, whose Decision took its batch` }
  switch (item.kind) {
    case 'accept': {
      const before = host.store.triggers.disposition(item.trigger_id)?.decisionId
      const decision = host.engine.decide(item.trigger_id, { kind: 'accept', title: item.title!, scope: item.title!, reason: { code: 'explicitRouted' },
        acknowledgement: item.acknowledgement!, name: item.worktree_name!, ...note })
      // A Decision that created no ticket is the item's refusal; one that existed before keeps what it was accepted with.
      if (decision.kind !== 'accept' || !decision.ticketId) return { refused: `Ticket was not created: ${reasonText(decision.reason)}` }
      if (decision.id === before) {
        return { decision: 'accept', reason: `Already accepted as ${decision.ticketId}; title and acknowledgement unchanged`, ticketId: decision.ticketId }
      }
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
    case 'attach': {
      const ticket = host.quietly(() => host.engine.attach(item.ticket_id!, item.trigger_id, item.note ?? undefined))
      return { reason: 'Attached: the ticket follows the trigger\'s thread and receives the trigger', ticketId: ticket.id }
    }
    // Through `engine.decide`, so only a person's message the gate admits with explicit strength stops a ticket.
    case 'stop': {
      const decision = host.engine.decide(item.trigger_id, { kind: 'stop', ticketId: item.ticket_id!, reason: item.reason || { code: 'humanStop' } })
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
    case 'ignore': {
      const decision = host.engine.decide(item.trigger_id, { kind: 'ignore', reason: item.reason! })
      return { ...fromDecision(decision), triggerIds: decision.triggerIds }
    }
  }
}
/**
 * `orchestrator_route`: routing decisions for several triggers in one call, in order. Each runs as its own Engine command; one
 * that is refused, or fails, is answered so, and the others still run.
 */
function routeTool(host: MainToolsHost): Tool {
  return tool({
    name: 'orchestrator_route',
    description: 'Route candidates, one item each by the card\'s trigger_id, in one call: accept an explicit request as a new ticket, attach a trigger to an existing ticket, stop a ticket on a person\'s stop message, or ignore a candidate that needs no ticket or stop, as dispatch says. Items run in order and each is answered on its own; a refused item leaves the others. An inferred candidate may be ignored here; accepting one goes through orchestrator_eval_decide.',
    schema: z.object({ decisions: z.array(RouteItemSchema).min(1).max(20) }).strict(),
    execute: async ({ decisions }) => {
      const decided = new Map<string, string>()
      const results = decisions.map(item => {
        const head = { trigger_id: item.trigger_id, kind: item.kind }
        const problem = invalid(item)
        if (problem) return { ...head, refused: problem }
        try {
          const result = route(host, item, decided)
          if ('refused' in result) return { ...head, ...result }
          for (const id of result.triggerIds ?? []) if (!decided.has(id)) decided.set(id, item.trigger_id)
          const ticket = result.ticketId ? host.store.tickets.get(result.ticketId) : undefined
          return { ...head, ...(result.decision ? { decision: result.decision } : {}), reason: result.reason,
            ...(ticket ? { ticket: ticketCard(ticket) } : {}) }
        } catch (error) {
          if (error instanceof UserError) return { ...head, refused: error.message }
          host.context.logger.warn('dsh-superagent could not route trigger %s: %s', item.trigger_id, String(error))
          return { ...head, refused: `Not recorded: ${error instanceof Error ? error.message : String(error)}; retry this item` }
        }
      })
      host.requestPass()
      return { results }
    },
  })
}
/** Builds the main Session's tools; `agent` scopes prompt preview resources to that Session. */
export function mainTools(host: MainToolsHost, agent: Agent): Tool[] {
  const resources: MainResourceHost = { ...host.resources, sessions: host.sessions, settings: host.settings }
  return [
    readTool('Read one page of a resource the resource parameter lists, such as the ticket list or a ticket. Follow next_offset, and next_resource where a page names one.',
      false, (resource, offset, limit, signal) => readResource(resources, resource, offset, limit, undefined, signal)),
    routeTool(host),
    tool({
      name: 'orchestrator_ticket_retry',
      description: 'Start a new assignment on an explicit human request to retry a ticket whose worker reported failed or blocked, or whose input was not delivered; the stalled one ends.',
      schema: z.object({ ticket_id: z.string() }).strict(),
      execute: async args => routed(host, { reason: 'Started a new assignment', ticketId: host.engine.retryTicket(args.ticket_id).id }),
    }),
    tool({
      name: 'orchestrator_ticket_request_status',
      description: 'Ask the worker of an idle ticket, one whose turn ended without a report, for a status report; for other tickets it sends nothing and returns the card.',
      schema: z.object({ ticket_id: z.string() }).strict(),
      execute: async args => {
        const reason = host.engine.requestStatus(args.ticket_id) ? 'Asked the worker for a status report' : 'The worker is not waiting; nothing was sent'
        return routed(host, { reason, ticketId: args.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_ticket_note',
      description: 'Tell a ticket\'s worker a fact from other work, such as what another ticket found; it grants no authority.',
      schema: z.object({
        ticket_id: z.string(),
        text: z.string().trim().min(1).refine(text => wordCount(text) <= IM_WORDS, `At most ${IM_WORDS} words`),
      }).strict(),
      execute: async args => {
        host.engine.note(args.ticket_id, args.text)
        return routed(host, { reason: 'Noted for the worker', ticketId: args.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_trigger_requeue',
      description: 'Queue a trigger for a fresh assessment, such as after its Source\'s access changed; a follow-up that reached a ticket comes back only from its worker.',
      schema: z.object({ trigger_id: z.string() }).strict(),
      execute: async args => {
        // A follow-up that reached a ticket is its worker's to judge, which hands back what is not its own; a person may still requeue it.
        const trigger = host.store.triggers.get(args.trigger_id)
        const owners = trigger ? followupOwners(trigger, host.store) : []
        if (owners.length) throw new UserError('workerDecides', { tickets: owners.join(', ') })
        const queued = host.quietly(() => host.engine.reevaluate(args.trigger_id))
        host.requestPass()
        return { queued }
      },
    }),
    tool({
      name: 'orchestrator_eval',
      description: 'Load a proactive candidate\'s window and its thread\'s tickets; repeated calls reuse them.',
      schema: z.object({ trigger_id: z.string() }).strict(),
      execute: async (args, signal) => host.assessor.context(args.trigger_id, signal),
    }),
    tool({
      name: 'orchestrator_eval_read',
      description: 'Read more of a candidate\'s context, always with its trigger_id: a message or stub whole by message_id, an image by image_id, the root, the parent, a thread page by cursor, or a file or directory by path.',
      schema: EvalReadSchema,
      execute: async (read, signal) => host.assessor.read(agent, read, signal),
    }),
    tool({
      name: 'orchestrator_eval_decide',
      description: 'Record the decision of an assessment, as admission describes it, after orchestrator_eval with the same trigger_id.',
      schema: z.object({ trigger_id: z.string().min(1), ...AssessmentSchema.shape }).strict(),
      execute: async ({ trigger_id, ...result }, signal) => {
        const decided = await host.assessor.decide(trigger_id, AssessmentSchema.parse(result), signal)
        return routed(host, { decision: decided.state as DecisionKind, reason: decided.reason, ticketId: decided.ticket_id })
      },
    }),
    tool({
      name: 'orchestrator_reply',
      description: `Send an answer to a human question, a ready result, or attention requiring human action, as the replies section says; the gate refuses anything else, such as progress. purpose=result needs a ticket in person/review after a ready report, a completed or merged one, or a dropped one whose matched rule asks for a closing message. IM limit: ${IM_WORDS} words.`,
      schema: z.object({
        trigger_id: z.string().optional().describe('The original human question, for an answer only.'),
        ticket_id: z.string().optional(),
        purpose: z.enum(['answer', 'result', 'attention']),
        human_action: z.string().trim().min(1).optional().describe('Required for attention: the ticket\'s current attention question.'),
        text: z.string().min(1).max(20000),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: args.purpose, text: args.text, ...(args.trigger_id ? { triggerId: args.trigger_id } : {}),
          ...(args.ticket_id ? { ticketId: args.ticket_id } : {}), ...(args.human_action ? { question: args.human_action } : {}) })
        await host.sendReplies()
        return { status: host.store.replyStatus(reply.id) ?? reply.status }
      },
    }),
    tool({
      name: 'orchestrator_thread_unsubscribe',
      description: 'Drop every ticket subscription on a thread. Later messages there no longer reach those tickets as context; a new positive decision can subscribe it again.',
      schema: z.object({ thread: z.string().describe('Thread key, for example github:123 or feishu:<chat>:<root message>') }).strict(),
      execute: async args => {
        return { removed: host.quietly(() => host.engine.unsubscribe(args.thread)), thread: args.thread }
      },
    }),
    tool({
      name: 'orchestrator_settings_save',
      description: 'Save a settings block on explicit human request (read blocks/revisions via orchestrator_read settings).',
      schema: z.object({
        block: z.enum(['policy', 'eval', 'executor', 'routing', 'budget', 'pause', 'source']).describe('pause toggles new Evals, dispatch and replies.'),
        source: z.string().min(1).optional().describe('With block=source: Source instance id.'),
        value: z.unknown().describe('Whole block; source takes { enabled, config }, pause takes { paused }.'),
        revision: z.number().int().nonnegative().describe('Block revision (ignored by pause).'),
      }).strict()
        .refine(args => (args.block === 'source') === (args.source !== undefined), 'source names the Source instance, with block source only'),
      execute: async args => {
        if (args.block === 'pause') return host.settings.pause(z.object({ paused: z.boolean() }).parse(args.value).paused, 'tool')
        // Strip context_delivery since the main Session initiated the save itself.
        const { context_delivery: _delivery, ...saved } = await host.settings.save(args.block === 'source' ? `source:${args.source!}` : args.block,
          args.value, args.revision, 'tool')
        return saved
      },
    }),
    tool({
      name: 'orchestrator_policy_sync',
      description: 'Refresh a Source\'s Policy allowlist from its external store (same as the Web button).',
      schema: z.object({ source: z.string() }).strict(),
      execute: async args => {
        const before = host.store.settings().policy.sources[args.source]?.allowed ?? []
        const after = (await host.settings.sync(args.source)).allowed
        const names = (from: typeof after, without: typeof after) => from.filter(item => !without.some(other => other.id === item.id))
          .map(item => item.name ?? item.id)
        return { source: args.source, allowed: after.length, added: names(after, before), removed: names(before, after) }
      },
    }),
    tool({
      name: 'orchestrator_prompts_save',
      description: 'Save a prompt config against baseRevision on explicit human request (read via orchestrator_read prompts).',
      schema: z.object({
        config: PromptConfigSchema,
        baseRevision: z.number().int().min(0).optional().describe('Revision to edit; required unless preview is true.'),
        preview: z.boolean().default(false).describe('true returns prompt-preview resources without saving.'),
      }).strict(),
      execute: async args => {
        if (args.preview) {
          const preview = host.prompts.preview(args.config)
          return { scope: preview.scope, previews: (['orchestrator', 'worker'] as const).map(role => {
            const resource = `prompt-preview/${key(agent.id, role, preview[role])}`
            host.resources.pages.set(`${agent.id}:${resource}`, preview[role])
            return { role, chars: preview[role].length, read: resource }
          }) }
        }
        if (args.baseRevision === undefined) throw new Error('Saving needs baseRevision, the revision the configuration edits')
        const { context_delivery: _delivery, ...saved } = await savePrompts(host, args.config, args.baseRevision, 'tool')
        return saved
      },
    }),
    ...(host.divisions ? [
      tool({
        name: 'orchestrator_dispatch',
        description: 'Open parallel division sessions for independent deliverables; finish single-part work here. '
          + 'Pass one `divisions` entry per deliverable: `division_id`, `title`, `brief` (what it delivers and which files it owns; no two sessions may edit one file), optional `depends_on`, optional `model` (`{provider, model}`) for a specific division. '
          + 'Reports arrive in one batch when all divisions finish, so do not poll.',
        schema: z.object({
          task_id: z.string().optional(),
          title: z.string(),
          brief: z.string(),
          workspace_id: z.string().optional(),
          directory: z.string().optional(),
          difficulty: z.number().optional(),
          reason: z.string().optional(),
          plan_key: z.string().optional(),
          divisions: z.array(z.object({
            division_id: z.string().optional(),
            title: z.string().optional(),
            brief: z.string().optional(),
            depends_on: z.array(z.string()).optional(),
          }).passthrough()).optional(),
        }),
        execute: async args => {
          const WorkItemArg = z.object({
            item_id: z.string().min(1),
            title: z.string().min(1),
            brief: z.string().min(1),
            kind: z.enum(['code', 'docs', 'research', 'config', 'other']).optional(),
            verification_mode: z.enum(['test_required', 'manual_acceptance']).optional(),
            depends_on: z.array(z.string()).optional(),
          })
          // `divisionId` is accepted as an alias of `division_id`: a model that copies the field name it sees in a result
          // would otherwise be refused for a spelling the schema itself never showed it.
          const ModelOverride = z.object({ provider: z.string().min(1), model: z.string().min(1), reasoningEffort: z.string().min(1).optional() })
          const DivisionArg = z.object({
            division_id: z.string().optional(),
            divisionId: z.string().optional(),
            id: z.string().optional(),
            title: z.string().optional(),
            goal: z.string().optional(),
            brief: z.string().optional(),
            scope: z.string().optional(),
            depends_on: z.array(z.string()).optional(),
            work_items: z.array(WorkItemArg).optional(),
            model: ModelOverride.optional(),
          }).passthrough().transform(raw => ({
            division_id: raw.division_id ?? raw.divisionId ?? raw.id ?? '',
            title: raw.title ?? (raw.goal ?? raw.brief ?? '').slice(0, 60),
            brief: (raw.brief ?? raw.goal ?? '') + (raw.scope ? `\nScope: ${raw.scope}` : ''),
            depends_on: raw.depends_on,
            work_items: raw.work_items,
            model: raw.model,
          })).refine(value => value.division_id.length > 0 && value.brief.trim().length > 0, { message: 'division_id and brief (or id and goal) are required', path: ['division_id'] })
          const parsedDivisions = (args.divisions as unknown[] | undefined)?.map(raw => DivisionArg.parse(raw))
          const { plan, reused, extraSessions } = await host.divisions!.dispatch({
            taskId: args.task_id,
            title: args.title,
            originSessionId: agent.id,
            workspaceId: args.workspace_id,
            directory: args.directory,
            brief: args.brief,
            difficulty: args.difficulty,
            reason: args.reason,
            planKey: args.plan_key,
            chatAutoDivision: host.sessions.isChatCoordinator?.(agent.id) ?? false,
            divisions: parsedDivisions?.map(d => ({
              divisionId: d.division_id,
              title: d.title,
              brief: d.brief,
              dependsOn: d.depends_on,
              ...(d.model ? { model: d.model } : {}),
              workItems: d.work_items?.map(i => ({
                itemId: i.item_id,
                title: i.title,
                brief: i.brief,
                kind: i.kind,
                verificationMode: i.verification_mode,
                dependsOn: i.depends_on,
              })),
            })),
          })
          return {
            task_id: plan.taskId,
            origin_session_id: plan.originSessionId,
            ...(plan.workspaceId ? { workspace_id: plan.workspaceId } : {}),
            directory: plan.directory,
            origin_model: plan.originModel,
            reused,
            extra_sessions: extraSessions,
            ...(extraSessions === 0 && plan.complexity.skipReason ? { no_division_reason: plan.complexity.skipReason } : {}),
            complexity: plan.complexity,
            divisions: plan.divisions.map(d => ({
              division_id: d.divisionId,
              title: d.title,
              session_id: d.sessionId,
              slot: d.slot,
              model: d.model,
              status: d.status,
              depends_on: d.dependsOn,
            })),
            ...(plan.workItems?.length ? { work_items: plan.workItems } : {}),
            ...(plan.deferredDivisions?.length ? {
              deferred_divisions: plan.deferredDivisions.map(d => ({
                division_id: d.divisionId,
                title: d.title,
                brief: d.brief,
                depends_on: d.dependsOn,
                status: d.status,
                reason: d.reason,
              })),
            } : {}),
          }
        },
      }),
      tool({
        name: 'orchestrator_division_send',
        description: 'Send to division. Pass optional `model` (`{provider, model}`) to switch its model.',
        schema: z.object({
          task_id: z.string(),
          division_id: z.string(),
          message: z.string(),
          request_id: z.string(),
        }).passthrough(),
        execute: async args => {
          const model = (args as { model?: { provider: string; model: string; reasoningEffort?: string } }).model
          return host.divisions!.sendToDivision({
          taskId: args.task_id, divisionId: args.division_id, message: args.message, requestId: args.request_id,
            ...(model ? { model } : {}),
          })
        },
      }),
      tool({
        name: 'orchestrator_division_status',
        description: 'Division status.',
        schema: z.object({ task_id: z.string().optional() }),
        execute: async args => args.task_id ? { plan: host.divisions!.get(args.task_id) ?? null } : { plans: host.divisions!.list() },
      }),
      tool({
        name: 'orchestrator_draft',
        description: 'Drafts.',
        schema: z.object({
          op: z.string(),
          draft_id: z.string().optional(),
          trigger_id: z.string().optional(),
          title: z.string().optional(),
          content: z.string().optional(),
          low_value: z.boolean().optional(),
          reason: z.string().optional(),
          status: z.string().optional(),
        }),
        execute: async args => {
          const op = z.enum(['create', 'confirm', 'revoke', 'discard', 'list']).parse(args.op)
          switch (op) {
            case 'create': {
              if (!args.trigger_id || !args.title || !args.content) {
                throw new Error('create requires trigger_id, title, and content')
              }
              const trigger = host.store.triggers.get(args.trigger_id)
              const target = trigger?.channel
                ? {
                    kind: 'outbox' as const,
                    channel: {
                      source: trigger.channel.source,
                      thread: trigger.channel.thread,
                      address: { ...trigger.channel.address },
                    },
                  }
                : { kind: 'session' as const, sessionId: agent.id }
              return {
                draft: host.divisions!.createSpeculativeDraft({
                  draftId: args.draft_id,
                  triggerId: args.trigger_id,
                  title: args.title,
                  content: args.content,
                  target,
                  lowValue: args.low_value,
                  discardReason: args.reason,
                }),
              }
            }
            case 'confirm': {
              if (!args.draft_id) throw new Error('confirm requires draft_id')
              return host.divisions!.confirmSpeculativeDraft(args.draft_id, { confirmedBy: agent.id })
            }
            case 'revoke': {
              if (!args.draft_id) throw new Error('revoke requires draft_id')
              return { draft: host.divisions!.revokeSpeculativeDraft(args.draft_id, args.reason) }
            }
            case 'discard': {
              if (!args.draft_id) throw new Error('discard requires draft_id')
              return { draft: host.divisions!.discardSpeculativeDraft(args.draft_id, args.reason) }
            }
            case 'list': {
              const allowed = ['draft', 'delivering', 'delivered', 'delivery_failed', 'revoked', 'discarded'] as const
              const st = args.status ? z.enum(allowed).parse(args.status) : undefined
              return { drafts: host.divisions!.listSpeculativeDrafts(st) }
            }
          }
        },
      }),
    ] : []),
  ]
}
