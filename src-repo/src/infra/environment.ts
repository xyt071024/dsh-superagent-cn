/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { existsSync, realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError, command } from './commands.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
/**
 * Where a worker's `gh` keeps its account, isolated from the operator's own.
 *
 * On Windows the `gh` shim that points at the right account is never executed — Windows runs no POSIX wrapper — so the
 * account is bound through this directory instead: `GH_CONFIG_DIR` makes the real `gh` read a config of its own, under the
 * state directory, and never the operator's `~/.config/gh`. That is also why it must not be the git config path.
 */
export const ghConfigDir = (stateDir: string): string => join(stateDir, 'worker-gh')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => cli === 'gh-api-token'
  ? '!f() { echo username=x-access-token; echo "password=$GH_TOKEN"; }; f'
  : `!${shellQuote(cli)} auth git-credential`

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  const left = real(a), right = real(b)
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG: undefined, GIT_CONFIG_SYSTEM: undefined,
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const head = (await readFile(file, 'utf8')).split(/\r?\n/, 2)
  const markers = [MARKER, ...LEGACY_MARKERS]
  return markers.some(marker => head.includes(marker) || head.includes(`rem ${marker}`))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'feishu'>, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const cmdQuote = (value: string): string => `"${value.replaceAll('"', '""')}"`
  const winRunScript = 'const p=require("node:path"),fs=require("node:fs"),cp=require("node:child_process"),real=x=>{try{return fs.realpathSync(x)}catch{return p.resolve(x)}},self=real(process.argv[1]).toLowerCase(),rest=(process.env.PATH||"").split(p.delimiter).filter(e=>{try{return real(e).toLowerCase()!==self}catch{return true}}).join(p.delimiter),prog=process.argv[2],args=process.argv.slice(3),ext=/\\.(cmd|bat)$/i.test(prog),r=ext?cp.spawnSync(process.env.ComSpec||"cmd.exe",["/d","/s","/c",prog,...args],{stdio:"inherit",env:{...process.env,PATH:rest}}):cp.spawnSync(prog,args,{stdio:"inherit",env:{...process.env,PATH:rest}});if(r.error){console.error(r.error.message);process.exit(1)}process.exit(r.status??1)'
  const winFailScript = 'console.error(process.argv[1]);process.exit(1)'
  const shim = async (name: string, body: string, winSpec: { kind: 'run'; program: string } | { kind: 'fail'; message: string }): Promise<void> => {
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
    if (process.platform === 'win32') {
      const cmdName = `${name}.cmd`
      const cmdTmp = join(dir, `.${cmdName}.${process.pid}.tmp`)
      const invoke = winSpec.kind === 'run'
        ? `${cmdQuote(process.execPath)} -e ${cmdQuote(winRunScript)} ${cmdQuote(dir)} ${cmdQuote(winSpec.program)} %*`
        : `${cmdQuote(process.execPath)} -e ${cmdQuote(winFailScript)} ${cmdQuote(winSpec.message)}`
      await writeFile(cmdTmp, `@echo off\r\nrem ${MARKER}\r\n${invoke}\r\n`)
      await rename(cmdTmp, join(dir, cmdName))
      kept.add(cmdName)
    }
  }
  const shimRaw = async (name: string, content: string): Promise<void> => {
    const tmp = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(tmp, content, { mode: 0o755 })
    await rename(tmp, join(dir, name))
    kept.add(name)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  if (github.cli === 'gh-api-token') {
    // Token mode without the `gh` binary: a small Node-backed `gh` shim serves `gh api` and `gh auth status` for workers.
    const script = `#!/bin/sh
${MARKER}
exec "${process.execPath}" -e 'const a=process.argv.slice(1),t=process.env.GH_TOKEN||"";if(a[0]==="auth"){console.log("Logged in to github.com");process.exit(0)}const i=a.indexOf("api"),p=i>=0?a[i+1]:"";const jq=(()=>{const j=a.indexOf("--jq");return j>=0?a[j+1]:""})();fetch("https://api.github.com/"+p.replace(/^\//,""),{headers:{authorization:"Bearer "+t,accept:"application/vnd.github+json","user-agent":"dsh-superagent"}}).then(async r=>{const x=await r.json();if(jq==="{name: .full_name, push: .permissions.push}"){console.log(JSON.stringify({name:x.full_name,push:!!(x.permissions&&x.permissions.push)}))}else if(jq&&jq.startsWith(".")&&!jq.includes(" ")){console.log(JSON.stringify(jq.slice(1).split(".").reduce((o,k)=>o&&o[k],x)))}else console.log(typeof x==="string"?x:JSON.stringify(x,null,2));process.exit(r.ok?0:1)}).catch(e=>{console.error(String(e));process.exit(1)})' "$@"`
    await shimRaw('gh', script)
  } else {
    await shim('gh', run(github.cli), { kind: 'run', program: github.cli })
  }
  await shim('lark-cli', feishu ? run(feishu.cli) : fail('lark-cli is unavailable: this installation has no Feishu bot.'),
    feishu ? { kind: 'run', program: feishu.cli } : { kind: 'fail', message: 'lark-cli is unavailable: this installation has no Feishu bot.' })
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(name)))) {
    const msg = `${name} is blocked in this installation; use gh, which acts as ${github.login}.`
    await shim(name, fail(msg), { kind: 'fail', message: msg })
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    '[credential "https://github.com"]', `\thelper = ${gitQuote(credentialHelper(github.cli))}`,
    '[url "https://github.com/"]', '\tinsteadOf = git@github.com:', '\tinsteadOf = ssh://git@github.com/',
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/**
 * The environment a worker command runs with: the overrides plus the shim directory in front of `path`.
 *
 * Every spawn of this plugin passes this object explicitly. `dsh-subprocess` merges it over the ambient parent
 * environment for that one child, so a worker gets its own `gh`, git configuration and `PATH` without the plugin
 * editing `process.env` - an edit that replaced the `gh` and `lark-cli` of every other plugin in the same process.
 */
export function workerEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): Record<string, string> {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => entry[1] !== undefined))
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** Find Git for Windows' POSIX shell without changing the host PATH or changing existing prepare commands. */
export function prepareShell(): string {
  if (process.platform !== 'win32') return 'sh'
  const entries = (process.env.PATH ?? '').split(delimiter).filter(Boolean)
  // Honour a shell explicitly on PATH before falling back to Git's bundled shell.
  for (const entry of entries) if (existsSync(join(entry, 'sh.exe'))) return join(entry, 'sh.exe')
  for (const entry of entries) {
    if (!existsSync(join(entry, 'git.exe'))) continue
    for (const relative of ['../bin/sh.exe', '../usr/bin/sh.exe', 'sh.exe']) {
      const shell = resolve(entry, relative)
      if (existsSync(shell)) return shell
    }
  }
  return 'sh'
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const handle = subprocess.spawn({ argv: command(argv), cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's GitHub credential helper. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal, env?: Record<string, string>): Promise<void> {
  const { github, stateDir } = deployment
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', 'credential.https://github.com.helper'], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), env).catch(() => '')).split('\0')
  if (helpers.join('\0') !== [`file:${workerGitConfig(stateDir)}`, credentialHelper(github.cli), ''].join('\0')) throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal, env?: Record<string, string>): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), env)
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
