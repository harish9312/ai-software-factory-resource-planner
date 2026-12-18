import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { scopeProblems } from '../src/checks.mjs'
import { changes } from '../src/workspace.mjs'

const config = { product: { protectedPaths: ['.github/', 'vendor/', '.vercel/', '.env'] } }

function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'factory-test-'))
  const g = (...a) => execFileSync('git', a, { cwd: dir })
  g('init', '-q')
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
  g('add', '-A')
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'base')
  return { dir, base: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir }).toString().trim() }
}

test('scope: allowed change passes', () => {
  const { dir, base } = repo()
  writeFileSync(join(dir, 'a.ts'), 'export const a = 2\n')
  assert.deepEqual(scopeProblems(dir, base, changes(dir, base), { config, spec: {} }), [])
})

test('scope: protected paths, env files, unapproved dependencies and secrets are caught', () => {
  const { dir, base } = repo()
  mkdirSync(join(dir, '.github'))
  writeFileSync(join(dir, '.github', 'x.yml'), 'on: push\n')
  writeFileSync(join(dir, '.env.local'), 'X=1\n')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  writeFileSync(join(dir, 'b.ts'), "const uri = 'mongodb+srv://user:hunter2@cluster.example.net/db'\n")
  const problems = scopeProblems(dir, base, changes(dir, base), { config, spec: { newDependencies: [] } })
  assert.ok(problems.some((p) => p.includes('.github/x.yml')))
  assert.ok(problems.some((p) => p.includes('.env.local')))
  assert.ok(problems.some((p) => p.includes('package.json')))
  assert.ok(problems.some((p) => p.includes('secret')))
})

test('scope: an empty change is a problem', () => {
  const { dir, base } = repo()
  assert.match(scopeProblems(dir, base, changes(dir, base), { config, spec: {} })[0], /Nothing changed/)
})
