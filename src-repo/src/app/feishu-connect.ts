/**
 * One-click Feishu (Lark) bot setup from AppID + AppSecret without overwriting the user's global lark-cli.
 * Uses an isolated HOME/USERPROFILE under `<stateDir>/feishu-home` and writes a dedicated wrapper script that
 * always points to that isolated profile with strict-mode=bot, suitable for `sources.feishu.config.cli`.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, chmodSync, readdirSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { homedir } from 'node:os'

function findRealLarkCli(): string | undefined {
  const envPath = (process.env.PATH ?? '').split(delimiter).filter(p => p && !p.includes('worker-bin'))
  const candidates: string[] = []
  const home = homedir()
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    candidates.push(
      join(appData, 'npm', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe'),
      join(home, 'AppData', 'Local', 'Programs', 'lark-cli', 'lark-cli.exe'),
    )
    for (const dir of envPath) candidates.push(join(dir, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe'), join(dir, 'lark-cli.exe'), join(dir, 'lark-cli'))
  } else {
    for (const dir of envPath) candidates.push(join(dir, 'lib', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli'), join(dir, 'lark-cli'))
    candidates.push('/usr/local/lib/node_modules/@larksuite/cli/bin/lark-cli', join(home, '.npm-global', 'lib', 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli'))
  }
  for (const c of candidates) if (existsSync(c)) return c
  // Scan common node prefix folders for a global install
  for (const dir of envPath) {
    const direct = join(dir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli')
    if (existsSync(direct) && !direct.includes('worker-bin')) return direct
  }
  void readdirSync
  return undefined
}

function runLark(exe: string, homeDir: string, args: string[], stdinText?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const env = {
    ...process.env,
    USERPROFILE: homeDir,
    HOME: homeDir,
    LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
    LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1',
  }
  return new Promise(resolve => {
    const child = execFile(exe, args, { cwd: homeDir, env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: stdout ?? '', stderr: stderr ?? (error ? error.message : '') })
    })
    if (child.stdin) {
      if (stdinText !== undefined) child.stdin.write(stdinText)
      child.stdin.end()
    }
  })
}

function writeWrapper(homeDir: string, exe: string): string {
  if (process.platform === 'win32') {
    const wrapper = join(homeDir, 'lark-bot.cmd')
    const content = [
      '@echo off',
      `set "USERPROFILE=${homeDir}"`,
      `set "HOME=${homeDir}"`,
      'set "LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1"',
      'set "LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1"',
      `"${exe}" %*`,
      '',
    ].join('\r\n')
    writeFileSync(wrapper, content, 'utf8')
    return wrapper
  }
  const wrapper = join(homeDir, 'lark-bot.sh')
  const content = [
    '#!/bin/sh',
    `export USERPROFILE="${homeDir}"`,
    `export HOME="${homeDir}"`,
    'export LARKSUITE_CLI_NO_UPDATE_NOTIFIER=1',
    'export LARKSUITE_CLI_NO_SKILLS_NOTIFIER=1',
    `exec "${exe}" "$@"`,
    '',
  ].join('\n')
  writeFileSync(wrapper, content, 'utf8')
  chmodSync(wrapper, 0o755)
  return wrapper
}

export interface FeishuAutoResult {
  ok: boolean
  cli?: string
  appId?: string
  botId?: string
  name?: string
  brand?: string
  error?: string
  step?: string
}

export async function setupFeishuBotAuto(stateDir: string, appIdRaw: string, appSecret: string, brandRaw = 'feishu'): Promise<FeishuAutoResult> {
  const appId = appIdRaw.trim()
  const brand = brandRaw === 'lark' ? 'lark' : 'feishu'
  if (!appId.startsWith('cli_')) return { ok: false, step: 'appId', error: '飞书 App ID 应以 cli_ 开头，请在飞书开放平台「凭证与基础信息」里复制' }
  if (!appSecret.trim()) return { ok: false, step: 'appSecret', error: '请填写 App Secret（会自动使用加密凭据保存）' }

  const exe = findRealLarkCli()
  if (!exe) {
    return { ok: false, step: 'lark-cli', error: '这台机器还没安装 lark-cli。请先在终端运行 `npm i -g @larksuite/cli`（或用国内镜像 `npm i -g @larksuite/cli --registry=https://registry.npmmirror.com`），装完再点「自动配置」。' }
  }

  const homeDir = join(stateDir, 'feishu-home')
  mkdirSync(homeDir, { recursive: true })

  const init = await runLark(exe, homeDir, ['config', 'init', '--app-id', appId, '--app-secret-stdin', '--brand', brand, '--force-init'], appSecret.trim())
  if (!init.ok) {
    return { ok: false, step: 'init', error: `飞书凭据初始化失败：${(init.stderr || init.stdout).trim().slice(0, 400)}` }
  }

  const strict = await runLark(exe, homeDir, ['config', 'strict-mode', 'bot'])
  if (!strict.ok) {
    return { ok: false, step: 'strict-mode', error: `设置机器人身份模式失败：${(strict.stderr || strict.stdout).slice(0, 300)}` }
  }

  const status = await runLark(exe, homeDir, ['auth', 'status'])
  const botReady = /"status"\s*:\s*"ready"/.test(status.stdout)

  const info = await runLark(exe, homeDir, ['api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson'])
  const firstLine = info.stdout.split(/\r?\n/).find(l => l.trim().startsWith('{')) ?? ''
  let botId: string | undefined
  let name: string | undefined
  try {
    const parsed = JSON.parse(firstLine) as { bot?: { open_id?: string; app_name?: string } }
    botId = parsed.bot?.open_id
    name = parsed.bot?.app_name
  } catch { /* ignore */ }

  const wrapper = writeWrapper(homeDir, exe)
  if (!botId) {
    return {
      ok: false, step: 'verify', appId, cli: wrapper,
      error: `已写入凭据，但机器人信息校验未通过。请检查：①App Secret 是否填错；②飞书应用后台是否已启用「机器人」能力并发布版本；③应用是否已开通获取机器人信息权限。详情：${(info.stderr || info.stdout).trim().slice(0, 300)}`,
    }
  }
  return {
    ok: true, cli: wrapper, appId, botId, name: name ?? appId, brand: brand === 'lark' ? 'lark' : 'feishu',
    ...(botReady ? {} : {}),
  }
}
