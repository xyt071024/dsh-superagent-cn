/**
 * 把本地 v0.3.10 源码整棵同步进仓库的 src-repo/。
 *
 * 为什么不用逐个 Contents API：266 个文件 = 266 次 PUT，慢且中途失败会留下半棵树。Git Trees API 一次建树、
 * 一次提交，要么全成要么全不成。
 *
 * 用法：node _tools/sync-src.mjs --dry | node _tools/sync-src.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const OWNER = 'xyt071024', REPO = 'dsh-superagent-cn', PREFIX = 'src-repo'
const HERE_DIR = path.dirname(fileURLToPath(import.meta.url))
const SRC = process.env.SA_SOURCE_DIR || [path.resolve(HERE_DIR, '..', '..', '当前源码'), path.resolve(HERE_DIR, '..', '..', 'src-repo')].find(p => fs.existsSync(path.join(p, 'package.json'))) || path.resolve(HERE_DIR, '..', '..', '当前源码')
const ROOT = path.resolve(SRC, '..', '..')
const DRY = process.argv.includes('--dry')

function readToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN.trim()
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN.trim()
  if (process.env.SA_TOKEN_FILE && fs.existsSync(process.env.SA_TOKEN_FILE)) {
    const v = fs.readFileSync(process.env.SA_TOKEN_FILE, 'utf8').trim()
    if (v) return v
  }
  try {
    const out = execFileSync(process.env.GH_CLI || 'gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (out) return out
  } catch { /* gh CLI not available or not logged in */ }
  throw new Error('no GitHub token: set GH_TOKEN / GITHUB_TOKEN, pass SA_TOKEN_FILE=<path>, or run `gh auth login`')
}
const TOKEN = readToken()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
/**
 * GitHub's secondary rate limit rejects a burst of content writes with 403 even when the primary quota is fine. The blob
 * endpoint is content-addressed, so retrying is safe: the same content yields the same sha.
 */
const api = async (url, options = {}) => {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { ...options, headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json',
      'User-Agent': 'sync-src', ...(options.headers || {}) } })
    const text = await res.text()
    let json; try { json = JSON.parse(text) } catch { json = { raw: text } }
    const limited = res.status === 403 && /rate limit/i.test(text)
    if (!limited || attempt >= 6) return { status: res.status, json }
    const wait = 5000 * attempt
    console.warn(`
  ! rate limited, retrying in ${wait / 1000}s (attempt ${attempt})`)
    await sleep(wait)
  }
}

// What belongs in the repository: the source tree a stranger needs to build the same plugin, plus the tools that
// turn it into a release. Logs, backups, caches and node_modules stay out.
const DIRS = ['src', 'tests', 'prompts', 'skills', 'locale', 'docs', 'examples', 'scripts']
const FILES = ['package.json', 'tsdown.config.ts', 'cordis.patch.yml', 'README.md', 'LICENSE', 'tsconfig.json',
  'SETUP.md', 'pnpm-lock.yaml', 'vitest.config.ts', '.gitignore']
const TOOLS = ['build-packages.mjs', 'make-dist.mjs', 'make-dist-zips.mjs', 'install-native.mjs',
  'sync-src.mjs', 'upload-dist.mjs', 'upload-docs.mjs']
const SKIP = /\.(bak|log|pyc)$|__pycache__|node_modules|\.DS_Store|^_t/

function collect() {
  const out = []
  for (const dir of DIRS) {
    const root = path.join(SRC, dir)
    if (!fs.existsSync(root)) continue
    const walk = base => {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, entry.name)
        if (SKIP.test(entry.name)) continue
        if (entry.isDirectory()) { walk(full); continue }
        out.push({ repo: `${PREFIX}/${path.relative(SRC, full).split(path.sep).join('/')}`, local: full })
      }
    }
    walk(root)
  }
  for (const name of FILES) {
    const full = path.join(SRC, name)
    if (fs.existsSync(full)) out.push({ repo: `${PREFIX}/${name}`, local: full })
  }
  // 构建脚本在 _build/，发布脚本在 _tools/；两处都找，避免同名脚本只同步一半。
  for (const name of TOOLS) {
    const full = [path.join(HERE_DIR, '..', '构建脚本', name), path.join(HERE_DIR, name), path.join(HERE_DIR, 'build', name)].find(p => fs.existsSync(p))
    if (full) out.push({ repo: `${PREFIX}/_tools/${name}`, local: full })
  }
  return out
}

const files = collect()
const skipped = files.filter(f => fs.statSync(f.local).size > 40 * 1024 * 1024)
if (skipped.length) throw new Error(`too large for the tree API: ${skipped.map(f => f.repo).join(', ')}`)
console.log(`${files.length} files to sync into ${PREFIX}/`)
if (DRY) { for (const f of files.slice(0, 5)) console.log(`  ${f.repo}`); console.log('  …'); process.exit(0) }

const head = await api(`https://api.github.com/repos/${OWNER}/${REPO}/git/ref/heads/main`)
if (head.status !== 200) throw new Error(`cannot read main: ${head.status}`)
const baseSha = head.json.object.sha, baseTree = head.json.object.sha

// Upload blobs in parallel batches; each blob is content-addressed, so a retry cannot corrupt anything.
const tree = []
let done = 0
// Four at a time with a pause between batches: twelve in parallel tripped the secondary rate limit at 180 files.
const BATCH = Number(process.env.SA_SYNC_BATCH || 4)
for (let i = 0; i < files.length; i += BATCH) {
  const batch = files.slice(i, i + BATCH)
  const results = await Promise.all(batch.map(async file => {
    const content = fs.readFileSync(file.local)
    const blob = await api(`https://api.github.com/repos/${OWNER}/${REPO}/git/blobs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content.toString('base64'), encoding: 'base64' }),
    })
    if (blob.status !== 201) throw new Error(`blob ${file.repo} failed: ${blob.status} ${JSON.stringify(blob.json).slice(0, 200)}`)
    // 100755 for what must be executable (the service script, shell entrypoints), 100644 otherwise.
    const executable = /(^|\/)scripts\/dsh-superagent$|\.sh$/.test(file.repo)
    return { path: file.repo, mode: executable ? '100755' : '100644', type: 'blob', sha: blob.json.sha }
  }))
  tree.push(...results)
  done += batch.length
  await sleep(250)
  process.stdout.write(`\r  uploaded ${done}/${files.length} blobs`)
}
console.log()

const made = await api(`https://api.github.com/repos/${OWNER}/${REPO}/git/trees`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ base_tree: baseTree, tree }),
})
if (made.status !== 201) throw new Error(`tree failed: ${made.status} ${JSON.stringify(made.json).slice(0, 300)}`)

const version = JSON.parse(fs.readFileSync(path.join(SRC, 'package.json'), 'utf8')).version
const commit = await api(`https://api.github.com/repos/${OWNER}/${REPO}/git/commits`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: `src: sync the v${version} source tree\n\nsrc-repo was still 0.2.0, so the published plugin could not be rebuilt or audited from the repository. This brings src, tests (including tests/relay.spec.ts), prompts, skills, locale, docs, scripts and _tools in line with the released package.`, tree: made.json.sha, parents: [baseSha] }),
})
if (commit.status !== 201) throw new Error(`commit failed: ${commit.status} ${JSON.stringify(commit.json).slice(0, 300)}`)

const moved = await api(`https://api.github.com/repos/${OWNER}/${REPO}/git/refs/heads/main`, {
  method: 'PATCH', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ sha: commit.json.sha, force: false }),
})
if (moved.status !== 200) throw new Error(`ref update failed: ${moved.status} ${JSON.stringify(moved.json).slice(0, 300)}`)
console.log(`\nsrc-repo synced to v${version}: ${commit.json.sha.slice(0, 8)} (${files.length} files)`)
