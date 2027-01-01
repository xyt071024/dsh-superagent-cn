/** Probes repository and account CLIs, configures the worker execution environment and command shims, and tracks setup readiness. */
import type { Context } from '@deepseek-ai/cordis'
import { UserError } from '../core/index.ts'
import { SETUP_FIELDS, githubAuthEnvironment, resolveDeployment, resolveFeishuBot, resolveMail, resolveOneBot, workerProbe,
  type Deployment, type Machine } from '../deployment.ts'
import { agentVariables, applyEnvironment, verifyEnvironment, withoutDirectory, workerBin, workerEnvironment, writeEnvironment } from '../infra/environment.ts'
import type { Settings, SettingsBlock } from '../policy.ts'
import { SetupError, type SetupProblem } from '../setup.ts'
import { verifyQqBotCredentials } from './integrations.ts'

export interface SetupHost {
  settings(): Settings
  readonly context: Context
  readonly machine: Machine
  readonly lifetime: AbortSignal
  restart(): void
}

export const kindOfInstance = (id: string, config?: Record<string, unknown>): string => {
  if (id in SETUP_FIELDS) return id
  // Suffix instance (`qq-work`) matches its longest registered SETUP_FIELDS prefix.
  const base = Object.keys(SETUP_FIELDS).filter(key => id.startsWith(`${key}-`)).sort((a, b) => b.length - a.length)[0]
  if (base) return base
  void config
  return id
}
const setupFields = (settings: Settings) =>
  JSON.stringify(Object.entries(settings.sources).sort(([a], [b]) => a.localeCompare(b))
    .map(([id, item]) => {
      const keys = SETUP_FIELDS[kindOfInstance(id, item.config)] ?? SETUP_FIELDS.github!
      return keys.map(key => item.config[key] ?? '')
    }))
export const setupChanged = (before: Settings, after: Settings): boolean => setupFields(before) !== setupFields(after)

/**
 * Resolves the target repository, GitHub account, and optional Feishu bot by probing CLIs, then writes and applies the isolated git and shim environment used by worker processes.
 * `Runtime` runs it at startup to gate orchestration readiness, while `Settings` uses it to validate account changes, update blocked command shims, and schedule restarts.
 */
export class Setup {
  private resolved?: Deployment
  problem?: SetupProblem
  feishuProblem?: SetupProblem
  /** PATH with the worker shim directory removed so the host's own CLI calls invoke the real binaries. */
  private readonly path: string
  /** Environment variables pointing agent subprocesses at the isolated git config and command shims. */
  private readonly variables: Record<string, string | undefined>
  /** 启动瞬间捕获的宿主环境变量快照（用于在隔离清理前保留 GH_TOKEN 等等价凭证回退）。 */
  private readonly hostEnv: Record<string, string | undefined>
  private restoreEnvironment?: () => void
  /** The environment every command this plugin spawns runs with once setup resolved, or undefined while it has not. */
  private workerEnv?: Record<string, string>
  constructor(private readonly host: SetupHost) {
    this.path = withoutDirectory(process.env.PATH ?? '', workerBin(host.machine.stateDir))
    this.variables = agentVariables(host.machine.stateDir)
    this.hostEnv = { ...process.env }
  }
  /** Host command environment with agent git variables applied and the worker shim directory excluded from PATH. */
  get commandEnvironment(): Record<string, string | undefined> {
    const githubAuth = githubAuthEnvironment(this.resolved)
    return { ...this.variables, ...(githubAuth ?? {}), PATH: this.path }
  }
  get deployment(): Deployment {
    if (!this.resolved) throw new Error(`dsh-superagent is waiting for setup: ${this.problem?.detail ?? 'setup has not run'}`)
    return this.resolved
  }
  /**
   * Variables a spawned command needs beyond the ambient environment, or undefined when the plugin is not isolating.
   *
   * With `isolateEnvironment` the worker variables travel with each spawn instead of being written into this process, so
   * probes, prepare commands and directory checks all pass this explicitly.
   */
  get spawnEnvironment(): Record<string, string> | undefined { return this.workerEnv }
  configured(): boolean { return this.resolved !== undefined }
  /** Resolve deployment accounts and apply the worker environment, recording `SetupError` failures in `problem`/`feishuProblem` and rethrowing unexpected errors. */
  /** Hot-reapply deployment settings after a save without restarting DSH. Keeps the previous deployment on failure. */
  async reload(settings: Settings): Promise<boolean> {
    const previous = this.resolved
    const previousProblem = this.problem
    this.problem = undefined
    this.restoreEnvironment?.()
    this.restoreEnvironment = undefined
    const ok = await this.run(settings)
    if (!ok) {
      this.resolved = previous
      this.problem = previousProblem ?? this.problem
    }
    return ok
  }
  async run(settings: Settings): Promise<boolean> {
    try { this.resolved = await this.resolve(settings); return true }
    catch (error) {
      if (!(error instanceof SetupError)) throw error
      this.problem = error.problem
      return false
    }
  }
  /** Trigger a restart to re-run setup, refusing if setup and Feishu are already healthy so running assignments are not interrupted. */
  check(): void {
    if (this.configured() && !this.feishuProblem) throw new UserError('setupComplete')
    void this.reload(this.host.settings()).catch(() => { /* reload keeps the recorded problem */ })
  }
  /** Defer the restart to the next macrotask so the current HTTP or tool caller receives its response first. */
  restart(): void { setTimeout(this.host.restart, 0) }
  /** Verify account CLIs for a modified source block before saving, ignoring setup errors belonging to other blocks. */
  /**
   * Verify a modified Source block before it is saved, and refuse the save when the check names that same block.
   *
   * OneBot and mail are checked here too, which is where they were missing: saving a QQ, WeChat, WeCom or mailbox card
   * used to succeed no matter what was typed, and the only feedback was a Source that stayed waiting for reasons the
   * panel never named. Each check runs against the saved settings own Source instance, so the message names the platform
   * and the server a person can actually fix, and a failure for a different block is ignored rather than refusing an
   * unrelated save.
   */
  async checkAccounts(block: SettingsBlock, settings: Settings): Promise<void> {
    const { machine } = this.host
    const named = block.startsWith('source:') ? block.slice('source:'.length) : undefined
    const config = named ? settings.sources[named]?.config ?? {} : {}
    const sourceKind = named ? kindOfInstance(named, config) : undefined
    const instance = sourceKind ? { kind: sourceKind, config } : undefined
    const check = sourceKind === 'feishu' ? resolveFeishuBot(machine, config, this.probe())
      : sourceKind === 'qq' || sourceKind === 'wechat' || sourceKind === 'wecom' ? resolveOneBot(instance!)
        : sourceKind === 'mail' ? resolveMail(instance!)
          : sourceKind === 'qqbot' ? resolveQqBotSettings(settings)
            : sourceKind === 'github' || !named ? resolveDeployment(machine, settings.sources.github?.config, this.probe(), this.path, this.currentHostEnv())
              : undefined
    if (!check) return
    await check.catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      if (!named) return // Non-source blocks (e.g. policy) keep ignoring deployment SetupErrors.
      // A check for an account block that failed on that same platform must refuse the save (suffixed instance included);
      // a failure belonging to another platform is ignored rather than blocking an unrelated account.
      if (error.place === sourceKind || (sourceKind === 'qqbot' && error.place === 'qq')) throw error
    })
  }
  async blockCommands(blocked: readonly string[]): Promise<void> {
    if (this.resolved) await writeEnvironment(this.resolved, blocked)
  }
  restore(): void { this.restoreEnvironment?.(); this.restoreEnvironment = undefined }
  /** Probes CLIs the way worker shells run them, using `stateDir` as `cwd` since it exists even before the repository clone is valid. */
  private probe() {
    const { context, machine, lifetime } = this.host
    return workerProbe(context.subprocess, machine.stateDir, machine.stateDir, lifetime)
  }
  private currentHostEnv(): Record<string, string | undefined> {
    return { ...this.hostEnv, ...process.env, GH_TOKEN: process.env.GH_TOKEN ?? this.hostEnv.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? this.hostEnv.GITHUB_TOKEN }
  }
  private async resolve(settings: Settings): Promise<Deployment> {
    const { context, machine, lifetime } = this.host
    const probe = this.probe()
    const deployment = await resolveDeployment(machine, settings.sources.github?.config, probe, this.path, this.currentHostEnv())
    const feishu = await resolveFeishuBot(machine, settings.sources.feishu?.config, probe).catch((error: unknown) => {
      if (!(error instanceof SetupError)) throw error
      this.feishuProblem = error.problem
      context.logger.warn('dsh-superagent leaves Feishu out: %s', error.message)
      return undefined
    })
    const resolved = { ...deployment, ...(feishu ? { feishu } : {}) }
    const machineProblem = (error: unknown): never => {
      if (error instanceof SetupError) throw error
      throw new SetupError('environmentFailed', { output: error instanceof Error ? error.message : String(error) })
    }
    await writeEnvironment(resolved, settings.executor.blockedCommands).catch(machineProblem)
    const githubAuth = githubAuthEnvironment(resolved)
    const workerEnv = workerEnvironment({ ...this.variables, ...(githubAuth ?? {}) }, machine.stateDir, this.path)
    // `isolateEnvironment` decides who gets the worker's variables: with it, every command this plugin spawns carries
    // them explicitly and this process keeps its own `PATH`, `gh` and git configuration, so other plugins are untouched.
    // Without it the old behaviour applies, for a host whose subprocess runtime cannot take an explicit environment.
    const isolate = machine.isolateEnvironment.get()
    this.workerEnv = isolate ? workerEnv : undefined
    if (!isolate) this.restoreEnvironment = applyEnvironment({ ...this.variables, ...(githubAuth ?? {}) }, machine.stateDir, this.path)
    await verifyEnvironment(resolved, context.subprocess, lifetime, this.workerEnv).catch((error: unknown) => {
      this.restore()
      machineProblem(error)
    })
    return resolved
  }
}

async function resolveQqBotSettings(settings: Settings): Promise<void> {
  const cfg = (settings.sources.qqbot?.config ?? {}) as { appId?: string; appSecret?: string }
  try { await verifyQqBotCredentials(cfg.appId ?? '', cfg.appSecret ?? '') }
  catch (error) {
    const err = new SetupError('onebotFailed', { platform: `QQBot AppID/AppSecret（${error instanceof Error ? error.message.slice(0, 100) : String(error)}）` })
    Object.defineProperty(err, 'place', { value: 'qqbot', enumerable: true })
    throw err
  }
}
