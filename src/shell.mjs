// Running commands. `sh` waits (for quick git calls); `run` streams (for installs, builds and
// tests), can be cancelled, and kills the whole process tree when it is.
import { spawn, spawnSync } from 'node:child_process'

export function sh(cmd, args, { cwd, input, allowFail = false, timeoutMs = 120_000, env } = {}) {
  const r = spawnSync(cmd, args, { cwd, input, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: env ?? process.env })
  const out = { ok: r.status === 0, code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? (r.error?.message ?? '') }
  if (!out.ok && !allowFail) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status ?? r.error?.code}): ${(out.stderr || out.stdout).trim().slice(0, 2000)}`)
  return out
}

export const git = (cwd, ...args) => sh('git', args, { cwd }).stdout.trim()
export const gitTry = (cwd, ...args) => sh('git', args, { cwd, allowFail: true })

export function hasCommand(cmd) {
  return sh('/bin/sh', ['-c', `command -v ${cmd}`], { allowFail: true }).ok
}

/**
 * Runs a shell line, calling onLine for every output line. Resolves with
 * { ok, code, seconds, tail } where tail is the last ~60 lines of output.
 */
export function run(line, { cwd, env, onLine, signal, timeoutMs = 30 * 60_000 } = {}) {
  return new Promise((done) => {
    const started = Date.now()
    const child = spawn('/bin/sh', ['-c', line], { cwd, env: { ...process.env, CI: '1', FORCE_COLOR: '0', ...env }, detached: true })
    const tail = []
    let rest = ''
    const take = (chunk) => {
      rest += chunk
      const lines = rest.split('\n')
      rest = lines.pop()
      for (const l of lines) {
        const clean = l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
        tail.push(clean)
        if (tail.length > 60) tail.shift()
        onLine?.(clean)
      }
    }
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGTERM')
      } catch {
        // already gone
      }
    }
    const timer = setTimeout(kill, timeoutMs)
    signal?.addEventListener('abort', kill, { once: true })
    child.stdout.setEncoding('utf8').on('data', take)
    child.stderr.setEncoding('utf8').on('data', take)
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', kill)
      if (rest) take('\n')
      done({ ok: code === 0 && !signal?.aborted, code, seconds: Math.round((Date.now() - started) / 100) / 10, tail: tail.join('\n') })
    })
  })
}

export const sleep = (ms, signal) =>
  new Promise((done) => {
    const t = setTimeout(done, ms)
    signal?.addEventListener('abort', () => (clearTimeout(t), done()), { once: true })
  })
