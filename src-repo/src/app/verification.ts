/**
 * Deterministic code-level completion gate for division sessions (no LLM judgement):
 * 1) Checks every declared expected output file exists and is non-empty.
 * 2) Runs the declared verification command (if any) for real in the task directory.
 * 3) On failure, sends the failure log back to the division for rework up to maxRework rounds,
 *    then records `failed` honestly so it never impersonates `completed`.
 */
import { existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'

export interface VerificationOutcome {
  passed: boolean
  failures: string[]
}

export function checkExpectedFiles(directory: string, files: readonly string[]): { missing: string[]; ok: boolean } {
  const missing: string[] = []
  for (const raw of files) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const full = isAbsolute(trimmed) ? trimmed : resolve(directory, trimmed)
    try {
      if (!existsSync(full) || !statSync(full).isFile() || statSync(full).size === 0) missing.push(trimmed)
    } catch {
      missing.push(trimmed)
    }
  }
  return { missing, ok: missing.length === 0 }
}

/**
 * Extract obvious expected deliverable file paths from a brief (e.g. `写入 reports/a.md`, `create src/foo.ts`).
 * Skips files mentioned only to say "do not modify / leave unchanged" so explanations about existing files don't fail.
 */
export function extractExpectedFiles(brief: string): string[] {
  const out = new Set<string>()
  const rx = /(?:[A-Za-z0-9_.-]+[\/])*[A-Za-z0-9_.-]+\.(?:md|txt|json|csv|py|ts|tsx|js|mjs|cjs|html|css|sh|ps1|yaml|yml|xml|toml|sql)\b/g
  for (const match of brief.matchAll(rx)) {
    const token = match[0]
    if (token.length < 5 || token.includes('node_modules') || token.startsWith('http')) continue
    const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    // Strip negated phrases before checking for positive write cues so "不要修改 test.js" isn't read as "修改 test.js".
    const withoutNeg = brief.replace(/(不要[^，。,\.\n]{0,15}|不动|只读|禁止修改|别改[^，。,\.\n]{0,10}|do not [^,.\n]{0,30}|don't [^,.\n]{0,30})/gi, ' ')
    const negNear = !new RegExp(`(?:写入|生成|创建|产出|写到|新建|create|write|produce)[^\\n]{0,20}${esc}`, 'i').test(withoutNeg)
      && new RegExp(`(不要|不动|只读|禁止|别改|do not|don't|unchanged)[^\\n]{0,40}${esc}`, 'i').test(brief)
    const posNear = new RegExp(`(写入|生成|创建|产出|输出到|保存到|写到|新建|修复|修改|更新|write|create|produce|generate|save|output|fix|edit|update)[^\\n]{0,30}${esc}`, 'i').test(withoutNeg)
      || new RegExp(`${esc}[^\\n]{0,20}(?:写入|生成|创建|保存)`, 'i').test(withoutNeg)
    if (negNear && !posNear) continue
    if (/^(package\.json|tsconfig\.json|README\.md)$/i.test(token) && !posNear) continue
    out.add(token)
  }
  return [...out].slice(0, 20)
}

/** Split a simple command line into executable + args, honoring double/single quotes. */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = []
  const re = /"([^"]*)"|'([^']*)'|([^\s"']+)/g
  for (const m of line.trim().matchAll(re)) parts.push(m[1] ?? m[2] ?? m[3] ?? '')
  return parts.filter(Boolean)
}

/** Extract an explicit verification command if the brief names one (e.g. `验证命令: pnpm test`, `run npm test`, `运行 pnpm test`). */
export function extractVerificationCommand(brief: string): { command?: string; args?: string[] } {
  const m = /(?:验证命令|测试命令|验收命令|verification[_ ]command)\s*[:：=]\s*`?([^`\n]+)`?/i.exec(brief)
    || /(?:run|execute|执行|运行)\s+`((?:npm|pnpm|yarn|npx|pytest|python|node|go|cargo|tsc|vitest|bun)[^`\n]*)`/i.exec(brief)
    || /(?:run|execute|执行|运行)\s+((?:npm|pnpm|yarn|npx|pytest|python|node|go|cargo|tsc|vitest|bun)\s+[A-Za-z0-9_:./\\-]+(?:\s+--?[A-Za-z0-9_:=.-]+)*)/i.exec(brief)
  if (!m || !m[1]) return {}
  // "Run pnpm test to verify" / "npm test to verify": drop trailing purpose clause after " to " / " 看看" / " 并"
  const cut = m[1].trim().replace(/\s+(?:to\s+(?:verify|check|test|make sure)|看看|并验证|再验证).*/i, '')
  // Strip surrounding quotes/backticks that belong to quoting rather than an argument
  const raw = cut.replace(/^`+|`+$/g, '')
  const parts = splitCommandLine(raw)
  if (!parts[0]) return {}
  return { command: parts[0], args: parts.slice(1) }
}
