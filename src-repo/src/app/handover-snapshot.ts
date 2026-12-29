/**
 * Pure-code structured handover snapshot (no LLM call, no long chat transcript dump).
 * Extracts goal, TODO checklist, touched files, last verification results, and open questions from session events.
 */
export interface SnapshotInput {
  events: readonly { type: string; data: unknown }[]
  goalHint?: string | undefined
  directory?: string | undefined
  extraSections?: readonly string[] | undefined
}

function textOfMessage(value: unknown): string {
  if (!value || typeof value !== 'object') return ''
  const v = value as { content?: unknown; message?: unknown }
  if (v.message && typeof v.message === 'object') return textOfMessage(v.message)
  const content = v.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(block => (block && typeof block === 'object' && 'text' in block && typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')).filter(Boolean).join('\n')
  }
  return ''
}

function clip(text: string, max: number): string {
  const t = text.replace(/\r\n/g, '\n').trim()
  if (t.length <= max) return t
  const keepHead = Math.floor(max * 0.55)
  const keepTail = Math.max(80, max - keepHead - 30)
  return t.slice(0, keepHead) + '\n…(omitted middle)…\n' + t.slice(-keepTail)
}

export function buildStructuredSnapshot(input: SnapshotInput): string {
  const { events } = input
  const todos: { content: string; status: string }[] = []
  const filesRead = new Set<string>()
  const filesEdited = new Set<string>()
  const commands: { cmd: string; ok: boolean; output: string }[] = []
  const userGoals: string[] = []
  const constraints: string[] = []
  const failures: { label: string; detail: string }[] = []
  const assistantNotes: string[] = []
  const lastCallById = new Map<string, { name: string; args: Record<string, unknown> }>()

  for (const ev of events) {
    const data = (ev.data ?? {}) as Record<string, unknown>
    if (ev.type === 'user/message') {
      const msg = (data.message ?? data) as { source?: { kind?: string } }
      const body = textOfMessage(data.message ?? data).trim()
      if (body && msg?.source?.kind !== 'notice' && !body.startsWith('[division_report]')) {
        userGoals.push(clip(body, 700))
        // Preserve explicit constraints ("only change X", "do not touch Y", "never...") across context handovers.
        for (const sentence of body.split(/[\n。！!]/)) {
          if (/(只改|只允许|不要动|别改|不准|禁止|必须保持|不动\S{0,12}|only (?:change|modify|edit)|do not (?:touch|modify)|never (?:edit|change)|must keep)/i.test(sentence) && sentence.trim().length <= 200) {
            constraints.push(clip(sentence, 200))
          }
        }
      }
      continue
    }
    if (ev.type === 'assistant/message') {
      const body = textOfMessage(data.message ?? data).trim()
      if (body) assistantNotes.push(clip(body, 600))
      const msg = (data.message ?? data) as { content?: unknown[] }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as { type?: string; id?: string; name?: string; arguments?: unknown; input?: unknown }
          if (b.type === 'tool-call' || b.type === 'tool_call') {
            const name = String(b.name ?? '')
            let args: Record<string, unknown> = {}
            const rawArgs = b.arguments ?? b.input
            if (typeof rawArgs === 'string') { try { args = JSON.parse(rawArgs) as Record<string, unknown> } catch { args = {} } }
            else if (rawArgs && typeof rawArgs === 'object') args = rawArgs as Record<string, unknown>
            if (b.id) lastCallById.set(b.id, { name, args })
            collectToolFile(name, args, filesRead, filesEdited)
            if ((name === 'todo_write') && Array.isArray(args.todos)) {
              todos.length = 0
              for (const t of args.todos) {
                if (t && typeof t === 'object') {
                  const tt = t as { content?: unknown; status?: unknown }
                  if (typeof tt.content === 'string') todos.push({ content: tt.content, status: String(tt.status ?? 'pending') })
                }
              }
            }
          }
        }
      }
      continue
    }
    if (ev.type === 'tool/result') {
      const msg = (data.message ?? data) as { toolCallId?: string; isError?: boolean; content?: unknown[] }
      const call = msg.toolCallId ? lastCallById.get(msg.toolCallId) : undefined
      if (call && (call.name === 'bash' || call.name === 'pwsh')) {
        const out = Array.isArray(msg.content) ? msg.content.map(x => textOfMessage({ content: [x] })).join('') : textOfMessage(msg)
        commands.push({ cmd: clip(String(call.args.command ?? ''), 140), ok: !msg.isError, output: clip(out, 300) })
        if (msg.isError && commands.length <= 4 || !msg.isError) {
          if (msg.isError) failures.push({ label: `command ${clip(String(call.args.command ?? ''), 80)}`, detail: clip(out, 240) })
        }
        if (commands.length > 3) commands.shift()
      }
    }
  }

  const goal = userGoals[0] || input.goalHint || '(see current task brief)'
  const lastUser = userGoals.length > 1 ? userGoals[userGoals.length - 1] : undefined
  const openTodos = todos.filter(t => t.status !== 'completed' && t.status !== 'cancelled')
  const doneTodos = todos.filter(t => t.status === 'completed')

  const lines: string[] = [
    '## Handover snapshot (compiled by code from durable session state, not an LLM summary)',
    `Working directory: ${input.directory ?? '(unchanged)'}`,
    '',
    '### Goal / original request',
    goal,
    ...(lastUser && lastUser !== goal ? ['', '### Most recent request', lastUser] : []),
    ...(input.extraSections && input.extraSections.length ? ['', ...input.extraSections] : []),
  ]
  lines.push('', '### Open TODO items', ...(openTodos.length ? openTodos.slice(0, 20).map(t => `- [ ] (${t.status}) ${t.content}`) : ['- (none recorded via todo_write)']))
  if (doneTodos.length) lines.push(`(${doneTodos.length} TODO item(s) already marked completed)`)

  lines.push('', '### Files edited / written')
  lines.push(...(filesEdited.size ? [...filesEdited].slice(-30).map(f => `- ${f}`) : ['- (none recorded)']))
  if (filesRead.size) lines.push('', `Files read (${filesRead.size} unique, recent sample):`, ...[...filesRead].slice(-15).map(f => `- ${f}`))

  lines.push('', '### Last command / verification runs')
  lines.push(...(commands.length ? commands.map(c => `- [${c.ok ? 'ok' : 'ERROR'}] \`${c.cmd}\` -> ${c.output.replace(/\n+/g, ' | ') || '(no output)'}`) : ['- (no shell commands recorded near handover)']))

  lines.push('', '### Constraints stated by the user (do not violate)', ...(constraints.length ? [...new Set(constraints)].slice(-10).map(c => `- ${c}`) : ['- (none explicitly recorded)']))
  lines.push('', '### Failed attempts / errors not to repeat blindly', ...(failures.length ? failures.slice(-5).map(f => `- [${f.label}] ${f.detail.replace(/\n+/g, ' | ')}`) : ['- (none recorded)']))
  if (assistantNotes.length) {
    lines.push('', '### Last progress note from previous context', clip(assistantNotes[assistantNotes.length - 1]!, 800))
  }
  lines.push('', 'Rule: continue directly from this state. Do NOT re-read every file from scratch or redo completed TODO items; verify a file quickly only if you are about to edit it and its content is no longer in context.')
  return lines.join('\n')
}

function collectToolFile(name: string, args: Record<string, unknown>, readSet: Set<string>, editSet: Set<string>): void {
  const paths: string[] = []
  for (const key of ['file_path', 'path', 'file', 'absolute_path', 'target_path']) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) paths.push(v)
  }
  if (Array.isArray(args.paths)) for (const v of args.paths) if (typeof v === 'string') paths.push(v)
  const isEdit = ['edit', 'write', 'str_replace', 'replace_in_file', 'create_file'].includes(name) || name.includes('replace')
  const isRead = ['read', 'glob', 'grep', 'read_image', 'ops_inspect_local_file', 'ops_grep', 'ops_glob'].includes(name)
  for (const p of paths) {
    if (p.startsWith('http')) continue
    if (isEdit) editSet.add(p)
    else if (isRead) readSet.add(p)
  }
}
