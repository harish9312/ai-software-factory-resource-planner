// Three kinds of settings:
// - factory.config.json: how the product is built, checked and deployed (in git, same everywhere)
// - factory.config.local.json: this deployment's own values over it: the release branch and
//   production URLs (copy factory.config.local.example.json). Never committed.
// - .factory/local.json: this machine's settings, chosen in the UI (the repository folder,
//   whether to deploy by itself). Never committed.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const DATA = resolve(ROOT, 'data')
const LOCAL = resolve(ROOT, '.factory', 'local.json')
const OVERRIDES = resolve(ROOT, 'factory.config.local.json')

/** Objects merge key by key; anything else (strings, arrays) is replaced. */
export function merge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? merge(base[k], v) : v
  return out
}

/** Still the example values from factory.config.json? */
export const isPlaceholder = (value) => /example\.com|^the branch /.test(String(value ?? ''))

export const expandHome = (p) => String(p ?? '').trim().replace(/^~(?=$|\/)/, homedir())

export function loadConfig() {
  const shared = JSON.parse(readFileSync(resolve(ROOT, 'factory.config.json'), 'utf8'))
  const config = existsSync(OVERRIDES) ? merge(shared, JSON.parse(readFileSync(OVERRIDES, 'utf8'))) : shared
  const local = existsSync(LOCAL) ? JSON.parse(readFileSync(LOCAL, 'utf8')) : {}
  return {
    ...config,
    local,
    repoPath: local.repoPath ? resolve(expandHome(local.repoPath)) : null,
    deployMode: local.deployMode ?? config.line.deploy, // "auto" | "hold"
  }
}

export function saveLocal(patch) {
  const current = existsSync(LOCAL) ? JSON.parse(readFileSync(LOCAL, 'utf8')) : {}
  mkdirSync(dirname(LOCAL), { recursive: true })
  writeFileSync(LOCAL, `${JSON.stringify({ ...current, ...patch }, null, 2)}\n`)
}

/** "https://github.com/owner/repo.git" or "git@github.com:owner/repo.git" → "owner/repo". */
export function githubSlug(url) {
  const m = String(url ?? '').match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/)
  return m ? `${m[1]}/${m[2]}` : null
}

/** A plausible, routable email: what Vercel and GitHub can match to an account. */
export const isRealEmail = (email) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) && !/@(localhost|.*\.local)$/i.test(email)
