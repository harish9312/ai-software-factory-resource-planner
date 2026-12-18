import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeTool } from '../src/claude.mjs'
import { githubSlug } from '../src/config.mjs'
import { targetsOf } from '../src/workspace.mjs'

test('github remotes become owner/repo', () => {
  assert.equal(githubSlug('https://github.com/octo-org/web-app.git'), 'octo-org/web-app')
  assert.equal(githubSlug('git@github.com:octo-org/web-app.git'), 'octo-org/web-app')
  assert.equal(githubSlug('https://bitbucket.org/x/y.git'), null)
})

test('changed files map to the apps the deploy workflow redeploys', () => {
  assert.deepEqual(targetsOf(['backend/src/a.ts']), { api: true, frontend: false })
  assert.deepEqual(targetsOf(['src/pages/X.tsx', 'docs/a.md']), { api: false, frontend: true })
  assert.deepEqual(targetsOf(['README.md', '.github/workflows/x.yml', 'docs/x.png']), { api: false, frontend: false })
  assert.deepEqual(targetsOf(['backend/README.md', 'index.html']), { api: true, frontend: true })
})

test('tool calls read like a log', () => {
  const cwd = '/w'
  assert.equal(describeTool('Read', { file_path: '/w/src/a.ts' }, cwd).summary, 'Read src/a.ts')
  assert.equal(describeTool('Bash', { command: 'npm run lint' }, cwd).summary, '$ npm run lint')
  assert.match(describeTool('Grep', { pattern: 'NAV', path: '/w/src' }, cwd).summary, /Search for "NAV" in src/)
  const edit = describeTool('Edit', { file_path: '/w/x.ts', old_string: 'a', new_string: 'b' }, cwd)
  assert.equal(edit.file, 'x.ts')
  assert.equal(edit.new, 'b')
})

test('commit author emails Vercel can match to a GitHub account', async () => {
  const { isRealEmail } = await import('../src/config.mjs')
  assert.equal(isRealEmail('someone@example.com'), true)
  assert.equal(isRealEmail('factory@localhost'), false)
  assert.equal(isRealEmail('me@my-mac.local'), false)
  assert.equal(isRealEmail(''), false)
})

test('a local config file overrides the shared one key by key', async () => {
  const { merge, isPlaceholder } = await import('../src/config.mjs')
  const shared = { product: { name: 'App', releaseBranch: 'main', production: { frontend: 'https://your-frontend.example.com', apiHealth: '/health' } }, checks: [1, 2] }
  const merged = merge(shared, { product: { releaseBranch: 'release', production: { frontend: 'https://app.test' } }, checks: [3] })
  assert.deepEqual(merged, { product: { name: 'App', releaseBranch: 'release', production: { frontend: 'https://app.test', apiHealth: '/health' } }, checks: [3] })
  assert.equal(isPlaceholder(shared.product.production.frontend), true)
  assert.equal(isPlaceholder('https://app.test'), false)
})
