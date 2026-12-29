/** The bundle's patch, read with the entry-list dialect DSH reads bundle patches with, and the agent preset it defines. */
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ROUTER_PRESET, WORKER_PRESET } from '../src/app/sessions.ts'

interface Row { id?: string; name: string; disabled?: unknown; config?: Record<string, unknown> & { plugins?: Row[] } | Row[] }
/** The patch as DSH reads it: Cordis's include plugin parses `!!js` scalars, and applies the inserts to an entry list. */
async function patched(): Promise<Row[]> {
  const cordis = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/cordis/package.json'))
  const include = cordis.resolve('@deepseek-ai/cordis-plugin-include')
  const { entryListSchema, applyEntryPatches } = await import(include) as {
    entryListSchema: unknown; applyEntryPatches(data: Row[], patches: unknown[], warn: (message: string) => void): Row[] }
  const yaml = await import(createRequire(include).resolve('js-yaml')) as { load(text: string, options: { schema: unknown }): unknown }
  const patches = yaml.load(readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8'), { schema: entryListSchema }) as unknown[]
  const warnings: string[] = []
  const rows = applyEntryPatches([], patches, message => { warnings.push(message) })
  expect(warnings).toEqual([])
  return rows
}
/** Every plugin row of a preset, those inside groups too. */
const flat = (rows: readonly Row[]): Row[] => rows.flatMap(row => [row, ...Array.isArray(row.config) ? flat(row.config) : []])

/** A preset the patch defines, by its id. */
const presetOf = (rows: readonly Row[], id: string) => rows.map(row => row.config as { id?: string; order?: number; plugins: Row[] })
  .find(config => config?.id === id)!

it('defines the worker preset Executor Sessions run under, with a shell that moves long commands to the background', async () => {
  const rows = await patched()
  // Every Source that is its own plugin is inserted here, and each one also needs a build entry and an `exports` line.
  // `qq-watch` serves QQ, WeChat and WeCom from one factory; `mail-watch` serves IMAP/SMTP.
  expect(rows.map(row => row.id)).toEqual(['dsh-superagent', 'dsh-superagent-github', 'dsh-superagent-qq', 'dsh-superagent-qqbot', 'dsh-superagent-mail',
    'dsh-superagent-feishu', 'dsh-superagent-worker-preset', 'dsh-superagent-router-preset'])
  const preset = presetOf(rows, WORKER_PRESET)
  expect(preset.id).toBe(WORKER_PRESET)
  const plugins = flat(preset.plugins)
  const named = (name: string) => plugins.filter(row => row.name === name).map(row => row.config)
  expect(named('@deepseek-ai/dsh-bash-sandbox')).toEqual([{ timeoutMs: 20000, maxTimeoutMs: 20000 }])
  expect(named('@deepseek-ai/dsh-pwsh-sandbox')).toEqual([{ timeoutMs: 20000, maxTimeoutMs: 20000 }])
  expect(named('@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 15000, maxWaitTimeoutMs: 15000 }])
  expect(named('@deepseek-ai/dsh-tool-web')).toEqual([expect.objectContaining({ fetch: false })])
  // Spawned subagents run under standard, whose shell moves a command to the background only after 60 s; forked ones, which would run under
  // this preset, are left out.
  expect(named('@deepseek-ai/dsh-tool-subagent')).toEqual([expect.objectContaining({ provider: 'spawn', agentPreset: 'standard' })])
  // What a worker needs (including deliverable presentation and sampled/60s search), and none of what asks a person, plans, changes the profile, schedules, sets goals or runs workflows.
  expect(named('@deepseek-ai/dsh-tool-fs-search')).toEqual([{ sampleOverCapGlobResults: true, timeoutMs: 60000 }])
  for (const name of ['@deepseek-ai/dsh-tool-fs', '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-compaction-basic', '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-agent-instructions']) expect(named(name).length).toBeGreaterThan(0)
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-plan-mode', '@deepseek-ai/dsh-plugin-manager/tools',
    '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal', '@deepseek-ai/dsh-command-goal',
    '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names).not.toContain(name)
})

// The executor reads `agent.ctx.get('agentTeams')` to split a hard ticket and to start an independent reviewer, and
// `WORK_TOOLS` allow-lists the Team tools. The host profile (`@deepseek-ai/dsh-base`) already mounts
// `session-persistence-jsonl` at the root (`dshHomePath('sessions')`); re-mounting it inside the preset without `root`
// fails schema validation (`$.root missing required value`) and aborts `dsh-superagent-worker` preset activation, while
// re-mounting it with a separate `root` either leaks `sessionPersistence` or splits teammate sessions away from the
// host's `sessions/` directory.
it('mounts Agent Teams in the worker preset without re-mounting session-persistence-jsonl', async () => {
  const rows = await patched()
  const workerPlugins = flat(presetOf(rows, WORKER_PRESET).plugins)
  const routerPlugins = flat(presetOf(rows, ROUTER_PRESET).plugins)
  const workerNames = workerPlugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-experimental-agent-team', '@deepseek-ai/dsh-experimental-tool-agent-team']) {
    expect(workerNames, name).toContain(name)
  }
  expect(workerNames).not.toContain('@deepseek-ai/dsh-session-persistence-jsonl')
  expect(routerPlugins.map(row => row.name)).not.toContain('@deepseek-ai/dsh-session-persistence-jsonl')
  // Isolated, as every other service this preset provides is: without the isolate row the group leaks into root.
  // Also guarded by a `disabled` !!js expression so when the host profile already provides/enables Agent Teams at root
  // (e.g. `@deepseek-ai/dsh-experimental-agent-team-profile`), this preset skips mounting a duplicate `tool-agent-team`
  // that would double-register `prompt section "team:policy"` on every created agent.
  const group = workerPlugins.find(row => row.id === 'teams')!
  expect(group.name).toBe('cordis:group')
  expect((group as unknown as { isolate?: Record<string, unknown> }).isolate).toEqual({ agentTeams: true })
  expect(group.disabled).toBeDefined()
  expect(String((group.disabled as { __jsExpr?: string } | undefined)?.__jsExpr ?? group.disabled)).toContain('agentTeams')

  // Guard against future missing-required-config regressions by validating every resolvable DSH plugin schema.
  const req = createRequire(import.meta.url)
  for (const preset of [workerPlugins, routerPlugins]) {
    for (const row of preset) {
      if (row.name === 'cordis:group') continue
      let resolved: string | undefined
      try { resolved = req.resolve(row.name) } catch { resolved = undefined }
      if (!resolved) continue
      const mod = await import(resolved) as { Config?: (value: unknown) => unknown; default?: { Config?: (value: unknown) => unknown } }
      const schema = mod.Config ?? mod.default?.Config
      if (typeof schema === 'function') {
        expect(() => schema(row.config ?? {}), `${row.id} (${row.name})`).not.toThrow()
      }
    }
  }
})

it('defines the router preset the main Session and auto-division chats run under: a 20-second foreground shell, and the tools a chat needs to finish work itself', async () => {
  const rows = await patched()
  const router = presetOf(rows, ROUTER_PRESET), worker = presetOf(rows, WORKER_PRESET)
  expect(router.order).toBe(91)
  const plugins = flat(router.plugins)
  const named = (preset: Row[], name: string) => preset.filter(row => row.name === name).map(row => row.config)
  // The worker shell foreground budget is 20 seconds (15 s job wait), matching the router so builds/tests stay in turn. The router waits 20 seconds in the
  // foreground, so an ordinary build or test command stays in the turn that asked for it instead of becoming a job.
  for (const name of ['@deepseek-ai/dsh-bash-sandbox', '@deepseek-ai/dsh-pwsh-sandbox']) {
    expect(named(plugins, name), name).toEqual([{ timeoutMs: 20000, maxTimeoutMs: 20000 }])
    expect(named(flat(worker.plugins), name), name).toEqual([{ timeoutMs: 20000, maxTimeoutMs: 20000 }])
  }
  expect(named(plugins, '@deepseek-ai/dsh-tool-jobs')).toEqual([{ waitTimeoutMs: 15000, maxWaitTimeoutMs: 15000 }])
  // The tools it keeps: skill, bash, the job tools, and the file tools with writes, edits and search, so a chat that
  // turned on auto-division can finish a simple change in place. Only the internal coordinator Session is read-only, and
  // that restriction is applied in code rather than in this preset.
  for (const name of ['@deepseek-ai/dsh-tool-skill', '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context', '@deepseek-ai/dsh-compaction-basic',
    '@deepseek-ai/dsh-compaction-tool-result-pruner', '@deepseek-ai/dsh-tool-fs']) expect(named(plugins, name).length, name).toBeGreaterThan(0)
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs')).toEqual([undefined])
  expect(named(plugins, '@deepseek-ai/dsh-tool-fs-search')).toEqual([{ sampleOverCapGlobResults: true, timeoutMs: 60000 }])
  const names = plugins.map(row => row.name)
  for (const name of ['@deepseek-ai/dsh-tool-subagent', '@deepseek-ai/dsh-tool-subagent-control', '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-todo', '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present', '@deepseek-ai/dsh-plan-mode',
    '@deepseek-ai/dsh-plugin-manager/tools', '@deepseek-ai/dsh-plugin-market/tools', '@deepseek-ai/dsh-tool-schedule', '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-command-goal', '@deepseek-ai/dsh-tool-workflow', '@deepseek-ai/dsh-workflow-ptc']) expect(names, name).not.toContain(name)
})