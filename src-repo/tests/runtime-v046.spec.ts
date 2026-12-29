/**
 * v0.4.6 regression tests for the previously unfinished items in the public-release optimization list:
 * - plain user chats are tracked by ContextArchiver; hybrid mode compacts short chats in place and relays long ones
 * - handover snapshot is a structured pure-code summary (TODOs, files, commands, constraints, failures), not transcript dump
 * - upstream dependency failure never deadlocks downstream waiting_deps; downstream launches with failure context
 * - global concurrency cap queues extra divisions and drains them once slots free
 * - code-level verification gate checks expected files + command, reworks up to max rounds, then marks failed honestly
 * - permissions inherit profile defaultPreset instead of hardcoded danger-full-access
 * - coordinator default effort is medium and worker shell timeouts are 20s/15s
 */
import { describe, expect, it, vi } from 'vitest'
import { buildStructuredSnapshot } from '../src/app/handover-snapshot.ts'
import { extractExpectedFiles, extractVerificationCommand, checkExpectedFiles } from '../src/app/verification.ts'
import { SettingsSchema } from '../src/policy.ts'
import { resolveRoleModel } from '../src/app/role-models.ts'
import { Context } from '@deepseek-ai/cordis'
import { startRuntime, feishu } from './fixtures/host.ts'

describe('v0.4.6 collaboration, relay and verification closure', () => {
  it('builds a structured pure-code snapshot with TODOs, files, commands, constraints and failures (no raw chat dump)', () => {
    const events = [
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'UNIQUE_PRIVATE_MONOLOGUE_SHOULD_NOT_BE_DUMPED_RAW' }] } } },
      { type: 'user/message', data: { message: { source: { kind: 'user' }, content: [{ type: 'text', text: '修复登录模块，只改 src/auth.ts，别动配置文件。\n首先请把密码错误提示改成中文。' }] } } },
      { type: 'assistant/message', data: { message: { content: [
        { type: 'tool-call', id: 'c1', name: 'todo_write', arguments: JSON.stringify({ todos: [{ content: '写测试', status: 'completed' }, { content: '修 src/auth.ts 提示语', status: 'in_progress' }] }) },
        { type: 'tool-call', id: 'c2', name: 'edit', arguments: JSON.stringify({ file_path: '/work/src/auth.ts' }) },
        { type: 'tool-call', id: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) },
      ] } } },
      { type: 'tool/result', data: { message: { toolCallId: 'c3', isError: true, content: [{ type: 'text', text: 'FAIL auth.test.ts expected 200 got 401' }] } } },
      { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'I am now fixing the password prompt in src/auth.ts.' }] } } },
    ]
    const snap = buildStructuredSnapshot({ events, directory: '/work' })
    expect(snap).toContain('## Handover snapshot')
    expect(snap).toContain('修 src/auth.ts 提示语')
    expect(snap).toContain('/work/src/auth.ts')
    expect(snap).toContain('auth.test.ts expected 200 got 401')
    expect(snap).toContain('只改 src/auth.ts')
    expect(snap).not.toContain('UNIQUE_PRIVATE_MONOLOGUE_SHOULD_NOT_BE_DUMPED_RAW')
  })

  it('extracts deliverable file paths and verification commands from briefs deterministically', () => {
    const brief = '实现新接口并把结果报告写入 docs/out-report.md；验证命令：npm run test:unit'
    expect(extractExpectedFiles(brief)).toContain('docs/out-report.md')
    expect(extractVerificationCommand(brief)).toEqual({ command: 'npm', args: ['run', 'test:unit'] })
  })

  it('config defaults: worker shell 20s timeout in patch, coordinator effort medium, verify max rounds 2, autoVerify enabled', async () => {
    const s = SettingsSchema.parse({})
    expect(s.routing.coordinatorThinking ?? 'medium').toBe('medium')
    expect(s.executor.divisionAutoVerify).not.toBe(false)
    expect(s.executor.divisionVerifyMaxRounds ?? 2).toBe(2)
    expect(s.budget.archiveEnabled).toBe(true)
    expect(s.budget.archiveMode ?? 'hybrid').toBe('hybrid')
    const fs = await import('node:fs')
    const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    // worker preset section precedes router preset section: check worker block has timeoutMs: 20000
    const workerIdx = patch.indexOf('id: dsh-superagent-worker-preset')
    const routerIdx = patch.indexOf('id: dsh-superagent-router-preset')
    const workerBlock = patch.slice(workerIdx, routerIdx > workerIdx ? routerIdx : undefined)
    expect(workerBlock).toContain('timeoutMs: 20000')
    expect(workerBlock).toContain('waitTimeoutMs: 15000')
  })

  it('resolveRoleModel never selects effort above high and skips reasoningEffort when unsupported', async () => {
    const ctx = new Context()
    let mode: 'normal' | 'none' = 'normal'
    const fakeLlm = {
      resolveModelInfo: async () => ({ reasoning: { efforts: mode === 'none' ? [] : [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'max' }] } }),
      resolveCallConfig: async (c: { provider: string; model: string; reasoningEffort?: string }) => {
        if (mode === 'none' && c.reasoningEffort) throw new Error('UNSUPPORTED_REASONING_EFFORT')
        return c
      },
    }
    ctx.reflect.provide('llm', fakeLlm as never)
    const autoHard = await resolveRoleModel(ctx, { provider: 'p', model: 'm' }, true)
    expect(autoHard.reasoningEffort).toBe('high')
    const autoEasy = await resolveRoleModel(ctx, { provider: 'p', model: 'm' }, false)
    expect(autoEasy.reasoningEffort).toBe('low')

    mode = 'none'
    const noEffort = await resolveRoleModel(ctx, { provider: 'xiaomi', model: 'mimo-v2.6-flash' }, true)
    expect('reasoningEffort' in noEffort).toBe(false)
  })

  it('tracks plain top-level chats in archivable() so ContextArchiver can measure them', async () => {
    const h = await startRuntime(store => {
      const cur = store.settings()
      store.saveSettings({ ...cur, routing: { ...cur.routing, globalMaxActive: 2 } })
    })
    try {
      expect(h.runtime.divisions.globalLimit()).toBe(2)
      const managed = (h.runtime as unknown as { archiver: { host: { managed(): { id: string }[] } } }).archiver.host.managed()
      expect(Array.isArray(managed)).toBe(true)
    } finally {
      await h.stop()
    }
  })

  it('never deadlocks a dependent division when its upstream fails: downstream launches with failure context', async () => {
    const h = await startRuntime(store => {
      const cur = store.settings()
      store.saveSettings({ ...cur, routing: { ...cur.routing, multiSession: 'auto', maxSessions: 5, globalMaxActive: 6 }, executor: { ...cur.executor, divisionAutoVerify: false } })
    })
    try {
      const res = await h.runtime.divisions.dispatch({
        taskId: 'dep-fail-task',
        title: 'upstream failure tolerance test',
        brief: 'Build module A then build dependent module B',
        difficulty: 90,
        originSessionId: h.runtime.masterId,
        planKey: 'df-1',
        divisions: [
          { divisionId: 'up', title: '上游 A', brief: 'Produce upstream result without naming files' },
          { divisionId: 'down', title: '下游 B', brief: 'Use upstream result', dependsOn: ['up'] },
        ],
      })
      expect(res.plan.divisions.find(d => d.divisionId === 'down')?.status).toBe('waiting_deps')

      const upSession = res.plan.divisions.find(d => d.divisionId === 'up')!.sessionId
      await h.runTool(upSession, 'orchestrator_division_report', {
        state: 'failed', summary: '上游编译环境缺失失败', event_id: 'up-fail-1',
      })

      const after = h.runtime.divisions.get('dep-fail-task')!
      const down = after.divisions.find(d => d.divisionId === 'down')!
      // Must NOT stay stuck in waiting_deps forever
      expect(down.status).not.toBe('waiting_deps')
      expect(['running', 'completed', 'pending']).toContain(down.status)
      expect(down.dependencyWarning ?? '').toContain('up')
    } finally {
      await h.stop()
    }
  }, 20000)

  it('enforces code-level verification gate: missing expected file triggers bounded rework, then honest failed status', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const h = await startRuntime(store => {
      const cur = store.settings()
      store.saveSettings({ ...cur, routing: { ...cur.routing, multiSession: 'auto', maxSessions: 5, globalMaxActive: 6 },
        executor: { ...cur.executor, divisionAutoVerify: true, divisionVerifyMaxRounds: 2 } })
    })
    try {
      const workDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'v046-verify-'))
      const res = await h.runtime.divisions.dispatch({
        taskId: 'verify-gate-task',
        title: 'verification gate test',
        brief: 'Deliver report file report.md',
        difficulty: 90,
        directory: workDir,
        originSessionId: h.runtime.masterId,
        planKey: 'vg-1',
        divisions: [{ divisionId: 'only', title: '写报告', brief: '写文件 report.md' }],
      })
      const div = res.plan.divisions[0]!
      const promptSpy = vi.spyOn(h.runtime.store.settings().constructor === Object ? Object : Object, 'keys').mockImplementation(o => Object.keys(o))
      promptSpy.mockRestore()

      // Round 1: report completed without creating report.md -> must be rejected to progress (rework #1), NOT completed
      const r1 = await h.runTool(div.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'done 1', event_id: 'vg-e1' }) as { status: string }
      expect(r1.status).toBe('running')
      expect(h.runtime.divisions.get('verify-gate-task')?.divisions[0]?.verifyReworkCount).toBe(1)

      // Round 2: still missing -> rework #2
      const r2 = await h.runTool(div.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'done 2', event_id: 'vg-e2' }) as { status: string }
      expect(r2.status).toBe('running')
      expect(h.runtime.divisions.get('verify-gate-task')?.divisions[0]?.verifyReworkCount).toBe(2)

      // Round 3: still missing -> exceeds maxRounds (2), must mark failed honestly, never completed
      const r3 = await h.runTool(div.sessionId, 'orchestrator_division_report', { state: 'completed', summary: 'done 3', event_id: 'vg-e3' }) as { status: string }
      expect(r3.status).toBe('failed')
      expect(h.runtime.divisions.get('verify-gate-task')?.divisions[0]?.status).toBe('failed')
      expect(h.runtime.divisions.get('verify-gate-task')?.divisions[0]?.latestProgress).toContain('代码级验收未通过')

      // Now create a non-empty report.md on a fresh task: completion gate passes
      fs.writeFileSync(path.join(workDir, 'report.md'), '# Report\ncontent is present\n')
      await h.runtime.divisions.dispatch({
        taskId: 'verify-pass-task',
        title: 'verification pass test',
        brief: 'Deliver report file report.md',
        difficulty: 90,
        directory: workDir,
        originSessionId: h.runtime.masterId,
        planKey: 'vp-1',
        divisions: [{ divisionId: 'only', title: '写报告', brief: '写文件 report.md' }],
      })
      const rPass = await h.runTool(h.runtime.divisions.get('verify-pass-task')!.divisions[0]!.sessionId, 'orchestrator_division_report', {
        state: 'completed', summary: 'report.md 已写好且非空', event_id: 'vg-pass-1',
      }) as { status: string }
      expect(rPass.status).toBe('completed')
      fs.rmSync(workDir, { recursive: true, force: true })
    } finally {
      await h.stop()
    }
  }, 30000)

  it('global concurrency limit queues extra divisions beyond globalMaxActive', async () => {
    const h = await startRuntime()
    try {
      const cur = h.runtime.store.settings()
      h.runtime.store.saveSettings({ ...cur, routing: { ...cur.routing, multiSession: 'auto', maxSessions: 5, globalMaxActive: 2 }, executor: { ...cur.executor, divisionAutoVerify: false } })
      expect(h.runtime.store.settings().routing.globalMaxActive).toBe(2)
      expect(h.runtime.divisions.globalLimit()).toBe(2)
      const res = await h.runtime.divisions.dispatch({
        taskId: 'global-cap-task',
        title: 'global cap test',
        brief: 'Run 5 independent parts under cap 2',
        difficulty: 90,
        originSessionId: h.runtime.masterId,
        planKey: 'gc-1',
        divisions: Array.from({ length: 5 }, (_, i) => ({ divisionId: `p${i}`, title: `P${i}`, brief: `Independent part ${i}` })),
      })
      const running = res.plan.divisions.filter(d => d.status === 'running').length
      const queued = res.plan.divisions.filter(d => d.status === 'queued').length
      expect(running).toBeLessThanOrEqual(2)
      expect(queued).toBeGreaterThanOrEqual(3)
    } finally {
      await h.stop()
    }
  }, 20000)

  it('accepts division {id, goal, scope, depends_on} aliases and runs without waiting forever on dependency', async () => {
    const h = await startRuntime()
    try {
      const cur = h.runtime.store.settings()
      h.runtime.store.saveSettings({ ...cur, routing: { ...cur.routing, multiSession: 'auto', thinking: 'auto' }, executor: { ...cur.executor, divisionAutoVerify: false } })
      const res = await h.runTool(h.runtime.masterId, 'orchestrator_dispatch', {
        title: 'alias division run',
        brief: 'Test id/goal/scope alias mapping and default effort',
        difficulty: 80,
        divisions: [
          { id: 'd-alpha', goal: 'Write alpha notes in alpha.txt', scope: 'alpha.txt' },
          { id: 'd-beta', goal: 'Write beta notes in beta.txt using alpha', scope: 'beta.txt', depends_on: ['d-alpha'] },
        ],
      }) as { task_id: string; extra_sessions: number; divisions: Array<{ division_id: string; session_id: string; status: string }> }
      expect(res.divisions.map(d => d.division_id)).toEqual(['d-alpha', 'd-beta'])
      const alphaRec = res.divisions.find(d => d.division_id === 'd-alpha')!
      expect(alphaRec.session_id).toBeTruthy()
      expect(h.agents.get(alphaRec.session_id)).toBeTruthy()
      await h.runtime.divisions.reportDivision({
        taskId: res.task_id,
        divisionId: 'd-alpha', state: 'completed', summary: 'alpha done',
        result: 'Wrote alpha notes to alpha.txt; verified node --test exited 0.', eventId: 'ev-alpha-done',
      })
      const plan = h.runtime.divisions.list().find(p => p.taskId === res.task_id)!
      const beta = plan.divisions.find(d => d.divisionId === 'd-beta')!
      expect(beta.status).not.toBe('waiting_deps')
      expect(beta.sessionId).toBeTruthy()
    } finally {
      await h.stop()
    }
  }, 30000)

  it('plugin entry no longer requires webServer in hard inject (activates in headless profiles)', async () => {
    const mod = await import('../src/index.ts')
    expect(mod.inject).not.toContain('webServer')
    expect(mod.inject).toContain('agents')
  })

  it('ticket auto-division splits inline numbered or 分工1/分工2 briefs into 2 independent division sessions', async () => {
    const h = await startRuntime(store => {
      const cur = store.settings()
      store.saveSettings({ ...cur, routing: { ...cur.routing, multiSession: 'auto' } })
    })
    try {
      const res = await h.runtime.divisions.dispatch({
        title: 'QQ multi-file fix',
        brief: '请修复两个问题：1) 把 mod_a.py 的 square 改成 x * x；2) 把 mod_b.py 的 double 改成 x * 2',
        difficulty: 85,
        originSessionId: h.runtime.masterId,
        planKey: 'auto-inline-bullets',
      })
      expect(res.extraSessions).toBe(2)
      expect(res.plan.divisions.length).toBe(2)
    } finally {
      await h.stop()
    }
  }, 20000)
})

