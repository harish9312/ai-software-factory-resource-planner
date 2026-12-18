// The factory never works in the PM's own folder. It keeps two clones of it under data/workspaces/:
//   analysis  read-only, always at the latest release branch, for the analyst to read
//   build     where the developer works, one branch per requirement (factory/req-001)
// Both point their `origin` at GitHub (the same remote as the PM's folder), so deploying is
// a push from the build clone with the PM's own git credentials.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DATA, isRealEmail } from './config.mjs'
import { git, gitTry, run, sh } from './shell.mjs'
import * as store from './store.mjs'

export const pathOf = (name) => resolve(DATA, 'workspaces', name)

/**
 * The PM's git identity, as configured for their repository folder. Every factory commit is
 * authored by it: Vercel refuses to deploy a commit whose author isn't a GitHub account with
 * access to the project, and the commit message says the factory built it.
 */
export function identity(config) {
  const name = gitTry(config.repoPath, 'config', 'user.name').stdout.trim()
  const email = gitTry(config.repoPath, 'config', 'user.email').stdout.trim()
  if (!name || !email || !isRealEmail(email)) {
    throw new Error(`Set your git name and the email of your GitHub account (git config --global user.email …). Vercel only deploys commits by a GitHub user with access, and the factory commits as you. Found: ${name || 'no name'} <${email || 'no email'}>.`)
  }
  return { name, email }
}

/** Makes sure the clone exists and is fresh; leaves it detached at origin/<release>. Returns its base commit. */
export async function refresh(name, config, { reqId, signal } = {}) {
  const ws = pathOf(name)
  const remote = git(config.repoPath, 'remote', 'get-url', 'origin')
  if (!existsSync(resolve(ws, '.git'))) {
    mkdirSync(resolve(DATA, 'workspaces'), { recursive: true })
    reqId && store.log(reqId, 'info', `Creating the ${name} workspace (a clone of ${config.repoPath})`)
    sh('git', ['clone', '--quiet', '--no-checkout', config.repoPath, ws])
  }
  gitTry(ws, 'remote', 'set-url', 'origin', remote)
  const who = identity(config)
  git(ws, 'config', 'user.name', who.name)
  git(ws, 'config', 'user.email', who.email)
  const fetched = await run('git fetch --quiet --prune origin', { cwd: ws, signal, timeoutMs: 5 * 60_000 })
  if (!fetched.ok) throw new Error(`Could not fetch from GitHub (${remote}):\n${fetched.tail}`)
  const release = `origin/${config.product.releaseBranch}`
  gitTry(ws, 'rebase', '--abort')
  git(ws, 'checkout', '--quiet', '--force', '--detach', release)
  git(ws, 'clean', '-fdq') // untracked leftovers; ignored files (node_modules, dist) stay
  return git(ws, 'rev-parse', 'HEAD')
}

/** Installs dependencies where the lockfile changed since the last install (or nothing is installed). */
export async function ensureInstalled(ws, config, { reqId, stage, signal }) {
  for (const group of config.checks) {
    const dir = resolve(ws, group.dir)
    const lock = resolve(dir, 'package-lock.json')
    if (!existsSync(lock)) continue
    const hash = createHash('sha256').update(readFileSync(lock)).digest('hex')
    const stamp = resolve(dir, 'node_modules', '.factory-lock-hash')
    if (existsSync(stamp) && readFileSync(stamp, 'utf8') === hash) continue
    const id = `install-${group.target}`
    store.emit(reqId, 'check:start', { stage, checkId: id, name: `Install ${group.target} dependencies`, cmd: group.install, dir: group.dir })
    const r = await run(group.install, { cwd: dir, signal, timeoutMs: 15 * 60_000 })
    store.emit(reqId, 'check:end', { stage, checkId: id, ok: r.ok, seconds: r.seconds, tail: r.ok ? '' : r.tail })
    if (!r.ok) throw new Error(`Installing ${group.target} dependencies failed:\n${r.tail}`)
    writeFileSync(stamp, hash)
  }
}

export function startBranch(ws, branch, base) {
  git(ws, 'checkout', '--quiet', '-B', branch, base)
}

/** Commits everything, as the PM (refresh() set the workspace's identity). */
export function commitAll(ws, message) {
  git(ws, 'add', '-A')
  if (!git(ws, 'diff', '--cached', '--name-only')) return null
  git(ws, 'commit', '--quiet', '-m', message)
  return git(ws, 'rev-parse', '--short', 'HEAD')
}

/** Files changed since `base`, committed or not, with line counts. */
export function changes(ws, base) {
  git(ws, 'add', '-A')
  const out = git(ws, 'diff', '--cached', '--numstat', base)
  git(ws, 'reset', '--quiet')
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [added, deleted, file] = l.split('\t')
      return { file, added: Number(added) || 0, deleted: Number(deleted) || 0 }
    })
}

export function diff(ws, base) {
  return git(ws, 'diff', base, 'HEAD').slice(0, 1_500_000)
}

/** Which deployable apps a set of files touches, by the same rules as the deploy workflow. */
export function targetsOf(files) {
  const t = { api: false, frontend: false }
  for (const f of files) {
    if (f.startsWith('backend/')) t.api = true
    else if (!(f.startsWith('docs/') || f.startsWith('.github/') || f.endsWith('.md'))) t.frontend = true
  }
  return t
}
