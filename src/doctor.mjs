// Can this machine run the line? Checked when the PM picks the repository folder, and shown in
// the UI. Nothing here costs anything or changes anything.
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { expandHome, githubSlug, isPlaceholder, isRealEmail } from './config.mjs'
import { gitTry, hasCommand, sh } from './shell.mjs'

export function doctor(config, repoPathInput = config.repoPath) {
  const checks = []
  const add = (id, label, ok, detail, fix = '', level = ok ? 'ok' : 'fail') => checks.push({ id, label, ok, level, detail, fix })
  const repoPath = repoPathInput ? resolve(expandHome(repoPathInput)) : null
  const release = config.product.releaseBranch

  const p = config.product
  const unset = [['release branch', p.releaseBranch], ['frontend URL', p.production.frontend], ['API URL', p.production.api]].filter(([, v]) => isPlaceholder(v)).map(([k]) => k)
  add('settings', 'Release branch and production URLs', !unset.length, unset.length ? `Still the examples: ${unset.join(', ')}` : `${p.releaseBranch} → ${p.production.frontend}`, 'Copy factory.config.local.example.json to factory.config.local.json and fill it in, then restart')

  const major = Number(process.versions.node.split('.')[0])
  add('node', 'Node.js 20 or newer', major >= 20, `v${process.versions.node}`, 'Install Node 20+ from nodejs.org')

  // The repository
  let slug = null
  if (!repoPath || !existsSync(repoPath)) add('repo', 'Repository folder', false, repoPath ? `${repoPath} does not exist` : 'Not chosen yet', 'Enter the folder where Resource Planner is cloned')
  else if (!gitTry(repoPath, 'rev-parse', '--git-dir').ok) add('repo', 'Repository folder', false, `${repoPath} is not a git repository`, 'Pick the folder that contains .git')
  else {
    const remote = gitTry(repoPath, 'remote', 'get-url', 'origin').stdout.trim()
    slug = githubSlug(remote)
    add('repo', 'Repository folder', Boolean(slug), slug ? `${repoPath} → github.com/${slug}` : `origin is ${remote || 'missing'}, not GitHub`, 'The folder must be a clone of the GitHub repository')
    const isProduct = existsSync(resolve(repoPath, 'backend', 'package.json')) && existsSync(resolve(repoPath, 'package.json'))
    add('product', 'Looks like Resource Planner', isProduct, isProduct ? 'frontend at the root, API in backend/' : 'No backend/package.json here', 'Pick the resource-planner folder')
    if (slug) {
      const remoteHead = gitTry(repoPath, 'ls-remote', '--heads', 'origin', release)
      add('github', `GitHub access and the ${release} branch`, remoteHead.ok && remoteHead.stdout.includes(release), remoteHead.ok ? (remoteHead.stdout ? `${release} at ${remoteHead.stdout.slice(0, 7)}` : `No ${release} branch on GitHub`) : 'Cannot reach the repository', 'Make sure `git fetch` works in that folder (GitHub login)')
      const wf = gitTry(repoPath, 'show', `origin/${release}:.github/workflows/${config.product.deployWorkflow}`)
      const deploys = wf.ok && new RegExp(`branches:\\s*\\[[^\\]]*${release}`).test(wf.stdout)
      add('workflow', 'Deploy workflow on push', deploys, deploys ? `${config.product.deployWorkflow} deploys every push to ${release}` : `${config.product.deployWorkflow} not found on ${release} (fetch the folder first?)`, 'Production deploys come from that workflow', deploys ? 'ok' : 'warn')
    }

    // Who the factory commits as. Vercel deploys a commit only if its author is a GitHub user
    // with access to the project, so a made-up or local email blocks every deploy.
    const name = gitTry(repoPath, 'config', 'user.name').stdout.trim()
    const email = gitTry(repoPath, 'config', 'user.email').stdout.trim()
    const fix = 'git config --global user.name "Your Name" && git config --global user.email <the email of your GitHub account>'
    if (!name || !email || !isRealEmail(email)) add('identity', 'Git identity for commits', false, `${name || 'no name'} <${email || 'no email'}>`, fix)
    else {
      // Confirmed through a commit of yours already on GitHub: only its id is sent, never the email.
      const sha = slug ? gitTry(repoPath, 'log', '-1', '--format=%H', `--author=<${email}>`, `origin/${release}`).stdout.trim() : ''
      const login = sha && hasCommand('gh') ? sh('gh', ['api', `repos/${slug}/commits/${sha}`, '--jq', '.author.login // ""'], { allowFail: true }).stdout.trim() : ''
      add('identity', 'Commits as you', true, login ? `${name} <${email}>, GitHub user ${login}` : `${name} <${email}>, not yet confirmed as a GitHub account's email`, 'Vercel only deploys commits by a GitHub user who can deploy the project: use the email of that GitHub account (github.com/settings/emails)', login ? 'ok' : 'warn')
    }
  }

  // Claude Code, on this machine's login
  if (!hasCommand('claude')) add('claude', 'Claude Code CLI', false, 'Not installed', 'npm install -g @anthropic-ai/claude-code, then run `claude` and log in')
  else {
    const version = sh('claude', ['--version'], { allowFail: true }).stdout.trim()
    const status = sh('claude', ['auth', 'status'], { allowFail: true, timeoutMs: 20_000 })
    let loggedIn = false
    try {
      loggedIn = JSON.parse(status.stdout).loggedIn === true
    } catch {
      loggedIn = /logged in/i.test(status.stdout) && !/not logged in/i.test(status.stdout)
    }
    add('claude', 'Claude Code CLI, logged in', loggedIn, loggedIn ? version : `${version}: not logged in`, 'Run `claude` in a terminal and log in')
  }

  // GitHub CLI: watches the deploy and confirms push rights
  if (!hasCommand('gh')) add('gh', 'GitHub CLI (to watch deploys)', false, 'Not installed', 'brew install gh && gh auth login', 'warn')
  else {
    const auth = sh('gh', ['auth', 'status'], { allowFail: true })
    if (!auth.ok) add('gh', 'GitHub CLI (to watch deploys)', false, 'Not logged in', 'gh auth login', 'warn')
    else if (slug) {
      const push = sh('gh', ['api', `repos/${slug}`, '--jq', '.permissions.push'], { allowFail: true }).stdout.trim()
      add('gh', 'GitHub CLI, can push', push === 'true', push === 'true' ? 'Logged in with push access' : 'This account cannot push to the repository', 'Ask the repository owner for write access', push === 'true' ? 'ok' : 'fail')
    } else add('gh', 'GitHub CLI', true, 'Logged in')
  }

  const ready = checks.every((c) => c.level !== 'fail')
  return { ready, repoPath, slug, checks }
}
