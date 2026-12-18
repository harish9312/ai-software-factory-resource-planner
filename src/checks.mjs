// Machine quality control. The same commands the deploy workflow runs before it deploys (plus
// the backend's end-to-end tests), only for the apps the change touches, plus scope and secret
// checks on the diff. Cheap, deterministic, and run before any AI judgment.
import { resolve } from 'node:path'
import { git, run } from './shell.mjs'
import * as store from './store.mjs'
import { targetsOf } from './workspace.mjs'

const SECRET = /(AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY|gh[pousr]_[A-Za-z0-9]{20,}|sk-ant-[\w-]{20,}|xox[abp]-[\w-]{10,}|AIza[0-9A-Za-z_-]{30}|mongodb(\+srv)?:\/\/[^\s'"]*:[^\s'"@]+@)/

/** Problems with what changed, before any command runs. */
export function scopeProblems(ws, base, files, { config, spec }) {
  const problems = []
  if (!files.length) problems.push('Nothing changed: the developer made no changes.')
  for (const { file } of files) {
    const name = file.split('/').pop()
    const hit = name !== '.env.example' && config.product.protectedPaths.find((p) => file === p || file.startsWith(p) || name.startsWith(p))
    if (hit) problems.push(`Changed a protected path (${hit}): ${file}. Undo that change.`)
  }
  const approvedDeps = (spec.newDependencies ?? []).length > 0
  const deps = files.filter((f) => /(^|\/)package(-lock)?\.json$/.test(f.file))
  if (deps.length && !approvedDeps) problems.push(`Changed ${deps.map((f) => f.file).join(', ')} but the approved spec adds no dependencies. Undo it.`)
  git(ws, 'add', '-A') // include anything not committed yet
  const diff = git(ws, 'diff', '--cached', base, '--unified=0')
  git(ws, 'reset', '--quiet')
  const added = diff
    .split('\n')
    .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
  if (added.some((l) => SECRET.test(l))) problems.push('The diff contains something that looks like a secret (a key, token or connection string). Remove it.')
  return problems
}

/** Runs the checks for the apps touched. Emits check:start / check:end. Returns [{ name, ok, tail }]. */
export async function runChecks({ reqId, stage, ws, config, files, signal }) {
  const targets = targetsOf(files.map((f) => f.file ?? f))
  const results = []
  for (const group of config.checks) {
    if (!targets[group.target]) {
      store.emit(reqId, 'check:skip', { stage, target: group.target, reason: `no ${group.target === 'api' ? 'backend/' : 'frontend'} changes` })
      continue
    }
    for (const cmd of group.commands) {
      const checkId = `${group.target}:${cmd}`
      const name = `${group.target === 'api' ? 'API' : 'Frontend'} · ${cmd}`
      store.emit(reqId, 'check:start', { stage, checkId, name, cmd, dir: group.dir })
      let lines = 0
      const r = await run(cmd, {
        cwd: resolve(ws, group.dir),
        signal,
        timeoutMs: 20 * 60_000,
        onLine: (line) => {
          if (++lines % 25 === 0) store.emit(reqId, 'check:progress', { stage, checkId, line: line.slice(0, 200) })
        },
      })
      // The line that says how it went: "Tests: 122 passed", "Found 0 errors", "✓ built in 3s"…
      const out = r.tail.split('\n').filter((l) => l.trim() && !/^> /.test(l))
      const summary = (r.ok ? [/^Tests:/, /Found \d+ warnings? and \d+ errors?/, /built in/, /passed|✓/] : [/Tests:/, /error/i, /fail/i])
        .map((re) => out.filter((l) => re.test(l)).at(-1))
        .find(Boolean) ?? (r.ok ? 'passed' : out.at(-1) ?? '')
      store.emit(reqId, 'check:end', { stage, checkId, ok: r.ok, seconds: r.seconds, summary, tail: r.ok ? '' : r.tail })
      results.push({ name, cmd, dir: group.dir, ok: r.ok, tail: r.tail })
      if (signal?.aborted) return results
    }
  }
  return results
}
