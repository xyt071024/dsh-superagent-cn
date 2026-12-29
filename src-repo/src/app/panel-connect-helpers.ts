import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/** Resolve `gh` on PATH (including Windows .exe/.cmd), returning an absolute path or undefined. */
export async function resolveGhPath(): Promise<string | undefined> {
  const names = process.platform === 'win32' ? ['gh.exe', 'gh.cmd', 'gh.bat', 'gh'] : ['gh']
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)) {
    for (const name of names) {
      const full = join(dir, name)
      try {
        if (statSync(full).isFile()) { accessSync(full, constants.X_OK); return full }
      } catch { /* next */ }
    }
  }
  return undefined
}

export function findGitExecutable(): string {
  return process.platform === 'win32' ? 'git.exe' : 'git'
}
