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
 * Conservative: only tokens that look like real file paths with a code/doc extension, never prose words.
 */
export function extractExpectedFiles(brief: string): string[] {
  const out = new Set<string>()
  const rx = /(?:[A-Za-z0-9_.-]+[\/])*[A-Za-z0-9_.-]+\.(?:md|txt|json|csv|py|ts|tsx|js|mjs|cjs|html|css|sh|ps1|yaml|yml|xml|toml|sql)\b/g
  for (const match of brief.matchAll(rx)) {
    const token = match[0]
    if (token.length < 5 || token.includes('node_modules') || token.startsWith('http')) continue
    // Skip generic examples that are clearly illustrative package/script names unless phrased as deliverables.
    if (/^(package\.json|tsconfig\.json|README\.md)$/i.test(token) && !new RegExp(`(写入|生成|创建|产出|保存到|create|write|produce|generate|save)[^\n]{0,40}${token.replace('.', '\.')}`, 'i').test(brief)) continue
    out.add(token)
  }
  return [...out].slice(0, 20)
}

/** Extract an explicit verification command if the brief names one (e.g. `验证命令: pnpm test` or `run \`npm test\``). */
export function extractVerificationCommand(brief: string): { command?: string; args?: string[] } {
  const m = /(?:验证命令|测试命令|验收命令|verification[_ ]command)\s*[:：=]\s*`?([^`\n]+)`?/i.exec(brief)
    || /(?:run|执行)\s+`((?:npm|pnpm|yarn|npx|pytest|python|node|go|cargo|tsc)[^`\n]*)`/i.exec(brief)
  if (!m || !m[1]) return {}
  const parts = m[1].trim().split(/\s+/)
  return { command: parts[0], args: parts.slice(1) }
}
