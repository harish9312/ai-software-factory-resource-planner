// The AI workers: Claude Code in headless mode (`claude -p`), on the PM's own machine and
// login. Each station gets its own tool set and allowlist (`--permission-mode dontAsk` refuses
// anything not on the list, without asking). Output streams as JSON lines; every file read, edit,
// command and plan update becomes an event the UI shows live. The final answer must match a
// JSON schema (`structured_output`).
//
// Practice mode replays canned answers from fixtures/practice/, so the whole line can be
// shown for free.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { ROOT } from './config.mjs'
import { sleep } from './shell.mjs'
import * as store from './store.mjs'

const clip = (s, n) => {
  const t = typeof s === 'string' ? s : JSON.stringify(s ?? '')
  return t.length > n ? `${t.slice(0, n)}\n… (${t.length - n} more characters)` : t
}

/** One line a person can read, plus details for the UI, for a tool call. */
export function describeTool(name, input = {}, cwd = '') {
  const rel = (p) => (p ? (cwd && String(p).startsWith(cwd) ? relative(cwd, p) || '.' : p) : '')
  switch (name) {
    case 'Read':
      return { summary: `Read ${rel(input.file_path)}${input.offset ? ` from line ${input.offset}` : ''}`, file: rel(input.file_path) }
    case 'Edit':
      return { summary: `Edit ${rel(input.file_path)}`, file: rel(input.file_path), old: clip(input.old_string, 4000), new: clip(input.new_string, 4000) }
    case 'MultiEdit':
      return { summary: `Edit ${rel(input.file_path)} (${input.edits?.length ?? 0} changes)`, file: rel(input.file_path) }
    case 'Write':
      return { summary: `Write ${rel(input.file_path)}`, file: rel(input.file_path), content: clip(input.content, 4000) }
    case 'Glob':
      return { summary: `Find files ${input.pattern}${input.path ? ` in ${rel(input.path)}` : ''}` }
    case 'Grep':
      return { summary: `Search for "${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}${input.glob ? ` (${input.glob})` : ''}` }
    case 'Bash':
      return { summary: `$ ${input.command}`, command: input.command, why: input.description ?? '' }
    case 'TodoWrite':
      return { summary: 'Update the plan' }
    default:
      return { summary: name }
  }
}

const running = new Map() // reqId → Set of child processes

/**
 * Runs one Claude Code session. Returns { data, costUsd, sessionId, seconds, turns }.
 * `resume` continues an earlier session of the same station (used for rework and revisions).
 */
export async function runAgent(opts) {
  const { reqId, stage, label, cwd, system, prompt, schema, model, effort, budgetUsd, resume, signal, practice } = opts
  store.save(reqId, `${label}.prompt.md`, `<!-- appended system prompt -->\n${system}\n\n<!-- prompt -->\n${prompt}\n`)
  store.emit(reqId, 'agent:start', { stage, label, model, effort, resumed: Boolean(resume), promptChars: prompt.length })
  const started = Date.now()

  // Text and JSON arrive a few characters at a time; send them on a few times a second.
  const pending = { text: '', json: '' }
  let lastFlush = 0
  const flush = (force) => {
    if (!force && Date.now() - lastFlush < 200) return
    lastFlush = Date.now()
    if (pending.text) store.emit(reqId, 'agent:text', { stage, label, text: pending.text })
    if (pending.json) store.emit(reqId, 'agent:json', { stage, label, text: pending.json })
    pending.text = ''
    pending.json = ''
  }
  const tool = (id, name, input) => {
    flush(true)
    if (name === 'StructuredOutput') return
    store.emit(reqId, 'agent:tool', { stage, label, toolId: id, name, ...describeTool(name, input, cwd) })
    if (name === 'TodoWrite') store.emit(reqId, 'agent:todo', { stage, label, todos: (input.todos ?? []).map((t) => ({ text: t.content, status: t.status })) })
  }
  const toolResult = (id, ok, output) => store.emit(reqId, 'agent:result', { stage, label, toolId: id, ok, output: clip(output, 3000) })

  let final
  if (practice) final = await practiceRun({ ...opts, pending, flush, tool, toolResult })
  else final = await claudeRun({ ...opts, pending, flush, tool, toolResult })
  flush(true)

  store.save(reqId, `${label}.output.json`, final)
  const seconds = Math.round((Date.now() - started) / 100) / 10
  const costUsd = final.total_cost_usd ?? 0
  store.addCost(reqId, costUsd)
  store.emit(reqId, 'agent:end', { stage, label, costUsd, seconds, turns: final.num_turns ?? null, ok: !final.is_error })
  if (signal?.aborted) throw new Error('Stopped.')
  if (final.is_error || !final.structured_output) {
    const why = {
      error_max_budget_usd: `it reached its budget of $${budgetUsd} (raise ai.budgetUsd in factory.config.json)`,
      error_max_turns: 'it ran out of turns',
    }[final.subtype]
    throw new Error(`Claude (${label}) did not finish${why ? `: ${why}` : ` (${final.subtype ?? 'no answer'})`}. ${clip(final.result ?? '', 600)}`)
  }
  return { data: final.structured_output, costUsd, sessionId: final.session_id, seconds, turns: final.num_turns }
}

function claudeRun({ reqId, stage, label, cwd, system, prompt, schema, tools, allow, deny, model, effort, budgetUsd, resume, signal, pending, flush, tool, toolResult, timeoutMs = 60 * 60_000 }) {
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--model', model,
    '--tools', tools.join(','),
    '--allowedTools', allow.join(' '),
    '--permission-mode', 'dontAsk',
    '--append-system-prompt', system,
    '--json-schema', JSON.stringify(schema),
    '--strict-mcp-config',
    '--setting-sources', '',
    '--disable-slash-commands',
  ]
  if (deny?.length) args.push('--disallowedTools', deny.join(' '))
  if (effort) args.push('--effort', effort)
  if (budgetUsd) args.push('--max-budget-usd', String(budgetUsd))
  if (resume) args.push('--resume', resume)

  return new Promise((done, failed) => {
    const child = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    if (!running.has(reqId)) running.set(reqId, new Set())
    running.get(reqId).add(child)
    const blocks = new Map() // content block index → { kind, name }
    let buffer = ''
    let stderr = ''
    let final = null
    const kill = () => child.kill('SIGTERM')
    const timer = setTimeout(kill, timeoutMs)
    signal?.addEventListener('abort', kill, { once: true })

    const handle = (line) => {
      let m
      try {
        m = JSON.parse(line)
      } catch {
        return
      }
      if (m.type === 'system' && m.subtype === 'init') store.emit(reqId, 'agent:session', { stage, label, sessionId: m.session_id })
      if (m.type === 'result') final = m
      if (m.type === 'stream_event') {
        const ev = m.event
        if (ev.type === 'message_start') blocks.clear()
        if (ev.type === 'content_block_start') {
          const b = ev.content_block ?? {}
          blocks.set(ev.index, { kind: b.type, name: b.name })
          if (b.type === 'thinking') store.emit(reqId, 'agent:phase', { stage, label, phase: 'thinking' })
        }
        if (ev.type === 'content_block_delta') {
          const b = blocks.get(ev.index)
          if (ev.delta?.type === 'text_delta') pending.text += ev.delta.text
          if (ev.delta?.type === 'input_json_delta' && b?.name === 'StructuredOutput') pending.json += ev.delta.partial_json ?? ''
          flush()
        }
      }
      if (m.type === 'assistant') {
        for (const c of m.message?.content ?? []) if (c.type === 'tool_use') tool(c.id, c.name, c.input)
      }
      if (m.type === 'user') {
        for (const c of m.message?.content ?? []) {
          if (c?.type !== 'tool_result') continue
          const text = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x.text ?? '').join('\n')
          if (/^Structured output provided/.test(text)) continue
          toolResult(c.tool_use_id, !c.is_error, text)
        }
      }
    }

    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buffer += chunk
      for (let i = buffer.indexOf('\n'); i !== -1; i = buffer.indexOf('\n')) {
        handle(buffer.slice(0, i))
        buffer = buffer.slice(i + 1)
      }
    })
    child.stderr.on('data', (d) => (stderr += d))
    child.on('error', (e) => failed(new Error(`Could not start Claude Code (${e.message}). Is the \`claude\` CLI installed and on PATH?`)))
    child.on('close', (code, sig) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', kill)
      running.get(reqId)?.delete(child)
      if (buffer.trim()) handle(buffer)
      if (signal?.aborted) return failed(new Error('Stopped.'))
      if (sig) return failed(new Error(`Claude (${label}) was stopped (${sig}): it ran longer than ${Math.round(timeoutMs / 60_000)} minutes.`))
      if (!final) return failed(new Error(`Claude (${label}) ended without an answer (exit ${code}). If it says you are logged out, run \`claude\` and /login.\n${clip(stderr, 1500)}`))
      done(final)
    })
    child.stdin.end(prompt)
  })
}

/** Canned run: replays fixtures/practice/<station>.json with realistic pacing. */
async function practiceRun({ reqId, label, cwd, signal, pending, flush, tool, toolResult }) {
  const name = label.replace(/-\d+$/, '').replace(/-r\d+$/, '')
  const file = resolve(ROOT, 'fixtures/practice', `${name}.json`)
  if (!existsSync(file)) throw new Error(`No practice fixture for ${name}`)
  const fx = JSON.parse(readFileSync(file, 'utf8'))
  let i = 0
  for (const step of fx.activity ?? []) {
    if (signal?.aborted) break
    await sleep(step.wait ?? 700, signal)
    if (step.text) {
      for (const word of step.text.split(/(?<= )/)) {
        pending.text += word
        flush()
        await sleep(25, signal)
      }
      flush(true)
    }
    if (step.tool) {
      const id = `practice-${++i}`
      const input = Object.fromEntries(Object.entries(step.input ?? {}).map(([k, v]) => [k, k.endsWith('path') ? resolve(cwd, v) : v]))
      tool(id, step.tool, input)
      if (step.apply) applyEdit(cwd, step.apply)
      await sleep(400, signal)
      toolResult(id, step.ok !== false, step.output ?? 'ok')
    }
  }
  const text = JSON.stringify(fx.output, null, 1)
  for (let k = 0; k < text.length && !signal?.aborted; k += 40) {
    pending.json += text.slice(k, k + 40)
    flush()
    await sleep(30, signal)
  }
  return { structured_output: fx.output, total_cost_usd: 0, num_turns: fx.activity?.length ?? 0, session_id: `practice-${reqId}`, subtype: 'success' }
}

function applyEdit(cwd, { file, find, replace }) {
  const path = resolve(cwd, file)
  const text = readFileSync(path, 'utf8')
  if (text.includes(find)) writeFileSync(path, text.replace(find, replace))
}

/** Stops every Claude session working on a requirement. */
export function stopAgents(reqId) {
  for (const child of running.get(reqId) ?? []) child.kill('SIGTERM')
}

/** Fills {{placeholders}} in a prompt template. */
export const fill = (template, vars) => template.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `{{${k}}}`)
export const readPrompt = (name) => readFileSync(resolve(ROOT, 'prompts', name), 'utf8')
