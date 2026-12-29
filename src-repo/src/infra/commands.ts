/** Subprocess wrapper for running gh, lark-cli, and git commands under the deployment's configured accounts. */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { Deployment } from '../deployment.ts'
import { isTokenCli, runRestApi, storedToken } from '../app/integrations.ts'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000
/**
 * Turns an argv into one Node can actually spawn.
 *
 * Node cannot spawn a `.cmd` directly on Windows. For standard npm command shims, resolve the installed JavaScript
 * entry and invoke Node directly, so untrusted message text is never parsed by cmd.exe.
 *
 * `platform` is a parameter so the Windows branch can be tested from a host that is not Windows; the behaviour itself
 * only differs there, and every other executable is left exactly as it was.
 */
export function command(argv: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const [program, ...rest] = argv
  if (!program || platform !== 'win32') return [...argv]
  if (!/\.(cmd|bat)$/i.test(program)) return [...argv]
  let text: string
  try { text = readFileSync(program, 'utf8') } catch { throw new Error(`Cannot read Windows CLI launcher: ${basename(program)}`) }
  const match = /"%dp0%\\(node_modules\\[^"\r\n]+\.m?js)"/i.exec(text)
  if (!match) throw new Error(`Unsupported Windows CLI launcher: ${basename(program)}; configure an executable or npm-generated launcher`)
  const base = dirname(program)
  const entry = resolve(base, match[1]!)
  const rel = relative(base, entry)
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !statSync(entry).isFile()) throw new Error(`Invalid Windows CLI launcher: ${basename(program)}`)
  const localNode = join(base, 'node.exe')
  return [existsSync(localNode) && statSync(localNode).isFile() ? localNode : process.execPath, entry, ...rest]
}
/**
 * Error thrown by Commands when a CLI invocation fails, capturing stderr diagnostics, API error codes, and exit status without echoing command arguments.
 * Source channels and pollers inspect its code to distinguish deleted conversations from retryable failures.
 */
export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}
/** Extracts a sanitized error from a failed subprocess without echoing argv, which may contain message text. */
export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    try { parsed = JSON.parse(stderr.slice(stderr.indexOf('{'))) as typeof parsed }
    catch { /* Non-JSON CLI diagnostics are retained below. */ }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    // `gh` exits non-zero on HTTP errors (such as `gh: Not Found (HTTP 404)`) and on `gh: HTTP 304`, which ETag polling relies on.
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  return new CliError(`${basename(program)} ${ended(error)}`, undefined, exitCode)
}
function ended(error: unknown): string {
  const { killed, signal, code } = (error ?? {}) as { killed?: boolean; signal?: string | null; code?: unknown }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'printed more output than it may'
  // `execFile` timeout terminates the process with SIGTERM and sets `killed: true`.
  if (killed && signal === 'SIGTERM') return `timed out after ${TIMEOUT_MS / 1000} s`
  if (signal) return `was stopped by ${signal}`
  if (typeof code === 'number') return `exited with code ${code}`
  return typeof code === 'string' ? `could not run: ${code}` : 'failed'
}
export interface Tally { skipped: number }
/** Parses array elements against a schema, skipping invalid items and incrementing `tally.skipped`. */
export function validItems<T>(item: z.ZodType<T>, list: readonly unknown[], tally?: Tally): T[] {
  const items = list.flatMap(value => { const parsed = item.safeParse(value); return parsed.success ? [parsed.data] : [] })
  if (tally) tally.skipped += list.length - items.length
  return items
}
/** Rewrites Feishu error 232011 (bot not in chat) with remediation instructions. */
function membership(error: unknown): unknown {
  if (!(error instanceof CliError) || error.code !== 232011) return error
  const hint = 'The Feishu bot is not a member of the chat. Add the bot in the chat settings, then retry.'
  return new CliError(hint, error.code, error.exitCode)
}
/**
 * Executes gh, lark-cli, and git subprocesses with deployment account credentials, timeouts, and abort signals.
 * Restricts GitHub API calls to the configured repository and translates CLI failures into CliError instances for Sources, MasterAssessor, Outbox, and Settings.
 */
export class Commands {
  /**
   * @param resolved - returns the resolved deployment setup, or throws while setup is still pending.
   * @param environment - variables (or live getter) overriding `process.env` for every command (such as isolated git settings).
   */
  constructor(
    private readonly resolved: () => Deployment,
    private readonly environment: Record<string, string | undefined> | (() => Record<string, string | undefined>),
    private readonly signal: AbortSignal,
  ) {}
  private resolveEnv(): Record<string, string | undefined> {
    const base = typeof this.environment === 'function' ? this.environment() : this.environment
    try {
      if (!isTokenCli(this.deployment.github.cli)) return base
      const token = storedToken(this.deployment.stateDir, this.deployment.github.login)
      return token ? { ...base, GH_TOKEN: base.GH_TOKEN || token } : base
    } catch { return base }
  }
  get deployment(): Deployment { return this.resolved() }
  get repository(): string { return this.deployment.repository }
  withSignal(signal?: AbortSignal): Commands { return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal])) : this }
  async run(program: string, args: string[], cwd?: string): Promise<string> {
    try {
      const [actual, ...actualArgs] = command([program, ...args])
      const { stdout } = await exec(actual!, actualArgs, { cwd, signal: this.signal, timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...this.resolveEnv(), GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
      return stdout
    } catch (error) { throw commandError(error, program) }
  }
  /**
   * 受控验证命令执行入口：沿用本插件统一的 Windows `.cmd` 解析、隔离环境变量、生命周期 AbortSignal、超时与输出上限，
   * 返回结构化退出码与截断后的合并输出，供合并验证门禁安全执行并生成可信验证凭据。
   */
  async runChecked(program: string, args: string[], cwd?: string, timeoutMs = 30_000): Promise<{ exitCode: number; output: string }> {
    const [actual, ...actualArgs] = command([program, ...args])
    try {
      const { stdout, stderr } = await exec(actual!, actualArgs, {
        cwd,
        signal: this.signal,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, ...this.resolveEnv(), GH_PROMPT_DISABLED: '1', LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
      })
      const output = [stdout, stderr].filter(Boolean).join('\n').trim().slice(0, 4000) || '(exit 0)'
      return { exitCode: 0, output }
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; message?: string; code?: number | string }
      const exitCode = typeof err.code === 'number' && err.code !== 0 ? err.code : 1
      const output = [err.stdout, err.stderr, err.message].filter(Boolean).join('\n').trim().slice(0, 4000) || ended(error)
      return { exitCode, output }
    }
  }
  /** Runs the agent's GitHub CLI and parses its JSON output; callers should prefer `api`, which is restricted to the configured repository and validates output. */
  async gh<T>(args: string[]): Promise<T> { return JSON.parse(await this.run(this.deployment.github.cli, args)) as T }
  /**
   * Calls the GitHub API on a path within the configured repository, validating JSON output when a schema is provided
   * or returning raw CLI output (such as raw files or `--include` headers) when omitted.
   * @throws CliError with GitHub's HTTP status as `code` on failure.
   */
  async api<T>(schema: z.ZodType<T>, path: string, ...flags: string[]): Promise<T>
  async api(path: string, ...flags: string[]): Promise<string>
  async api<T>(schema: z.ZodType<T> | string, ...rest: string[]): Promise<T | string> {
    if (isTokenCli(this.deployment.github.cli)) {
      const token = storedToken(this.deployment.stateDir, this.deployment.github.login)
      if (!token) throw new CliError('GitHub token is not loaded; reconnect GitHub in Settings -> Sources')
      const argv = typeof schema === 'string' ? ['api', this.path(schema), ...rest] : ['api', this.path(rest[0] ?? ''), ...rest.slice(1)]
      const raw = await runRestApi(token, argv)
      return (typeof schema === 'string' ? raw : schema.parse(JSON.parse(raw))) as T | string
    }
    if (typeof schema === 'string') return this.run(this.deployment.github.cli, ['api', this.path(schema), ...rest])
    const [path = '', ...flags] = rest
    return schema.parse(await this.gh(['api', this.path(path), ...flags]))
  }
  /** Fetches all pages of a GitHub API list within the configured repository, skipping items that fail schema validation. */
  async pages<T>(item: z.ZodType<T>, path: string, tally?: Tally): Promise<T[]> {
    const pages = z.array(z.array(z.unknown())).parse(await this.gh(['api', this.path(path), '--paginate', '--slurp']))
    return validItems(item, pages.flat(), tally)
  }
  private path(path: string): string {
    const outside = /^\/|^[a-z]+:|(^|\/)\.\.?(\/|\?|$)/i.test(path)
    if (outside) throw new Error('GitHub calls are restricted to the configured repository')
    return path ? `repos/${this.repository}/${path}` : `repos/${this.repository}`
  }
  /**
   * Runs the Feishu bot's `lark-cli` and returns the JSON `data` payload.
   * @throws CliError with Feishu's error code on failure (rewriting 232011 when the bot is not in the chat).
   */
  async lark<T>(args: string[], cwd?: string): Promise<T> {
    const bot = this.deployment.feishu
    if (!bot) throw new Error('The Feishu Source has no working bot CLI')
    const output = await this.run(bot.cli, [...args, '--as', 'bot', '--format', 'json'], cwd)
      .catch((error: unknown) => { throw membership(error) })
    const result = JSON.parse(output) as { ok: boolean; data: T; error?: { code?: number; message?: string } }
    const code = result.error?.code
    if (!result.ok) throw membership(new CliError(`${result.error?.message ?? 'Feishu command failed'}${code ? ` (${code})` : ''}`, code))
    return result.data
  }
  /** Runs `git` on PATH using the agent's isolated git environment and credential helper. */
  async git(args: string[], cwd: string): Promise<string> { return this.run('git', args, cwd) }
}
