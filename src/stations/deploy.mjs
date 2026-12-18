// Station 4, deploy: production is whatever is on the release branch. The repository's own
// GitHub Actions workflow builds, tests and deploys every push to it (API first, then the
// frontend). So the factory:
//   1. brings the requirement's branch up to date with the release branch (re-checking if it moved)
//   2. squashes it into one commit, so a requirement is one revertable change
//   3. pushes it to the release branch with the PM's git credentials (fast-forward only)
//   4. watches the GitHub Actions run job by job (needs the `gh` CLI)
//   5. checks production answers
import { runChecks } from '../checks.mjs'
import { githubSlug, isRealEmail } from '../config.mjs'
import { git, gitTry, hasCommand, run, sh, sleep } from '../shell.mjs'
import * as store from '../store.mjs'
import { changes, ensureInstalled, pathOf, refresh } from '../workspace.mjs'

export async function deploy({ req, config, branch, spec, verdict, signal, onPushed }) {
  const practice = req.mode === 'practice'
  const ws = pathOf('build')
  const release = config.product.releaseBranch
  const step = (name, status, detail = '', extra = {}) => store.emit(req.id, 'deploy:step', { step: name, status, detail, ...extra })

  // 1. Up to date with the release branch?
  step('sync', 'running', `Checking ${release} for newer changes`)
  git(ws, 'checkout', '--quiet', '--force', branch)
  const fetched = await run('git fetch --quiet origin', { cwd: ws, signal })
  if (!fetched.ok) throw new Error(`Could not fetch from GitHub:\n${fetched.tail}`)
  const newer = Number(git(ws, 'rev-list', '--count', `HEAD..origin/${release}`))
  if (newer) {
    step('sync', 'running', `${release} has ${newer} newer commit(s): rebasing onto them`)
    const rebased = gitTry(ws, 'rebase', '--quiet', `origin/${release}`)
    if (!rebased.ok) {
      gitTry(ws, 'rebase', '--abort')
      step('sync', 'failed', `Conflicts with ${newer} newer commit(s) on ${release}`)
      throw new Error(`The change conflicts with newer commits on ${release}. Retry the requirement to rebuild it on the latest code.`)
    }
    await ensureInstalled(ws, config, { reqId: req.id, stage: 'deploy', signal })
    const checks = await runChecks({ reqId: req.id, stage: 'deploy', ws, config, files: changes(ws, `origin/${release}`), signal })
    if (checks.some((c) => !c.ok)) {
      step('sync', 'failed', 'Checks fail on top of the newer commits')
      throw new Error(`After rebasing onto ${release}, checks fail:\n${checks.filter((c) => !c.ok).map((c) => `${c.cmd}\n${c.tail.split('\n').slice(-20).join('\n')}`).join('\n\n')}`)
    }
    step('sync', 'done', `Rebased onto ${newer} newer commit(s); checks pass again`)
  } else step('sync', 'done', `Up to date with ${release}`)

  // 2. One commit per requirement.
  step('commit', 'running', 'Squashing into one commit')
  git(ws, 'reset', '--quiet', '--soft', `origin/${release}`)
  const message = [
    `${spec.title} (${req.id})`,
    '',
    verdict.releaseNotes,
    '',
    'Acceptance criteria:',
    ...spec.acceptanceCriteria.map((ac) => `- ${ac.id}: ${ac.text}`),
    '',
    `Built by the software factory from ${req.id}, approved by the PM; QA ${verdict.score}/10.`,
  ].join('\n')
  git(ws, 'commit', '--quiet', '-m', message) // authored by the PM: Vercel deploys only commits by a GitHub user with access
  const sha = git(ws, 'rev-parse', 'HEAD')
  step('commit', 'done', sha.slice(0, 7), { sha })

  // 3. Push to the release branch: this is what deploys.
  if (practice) step('push', 'skipped', `Practice run: nothing is pushed to ${release}`)
  else {
    if (signal?.aborted) throw new Error('Stopped.')
    step('push', 'running', `git push origin HEAD:${release}`)
    const pushed = await run(`git push origin HEAD:refs/heads/${release}`, { cwd: ws, timeoutMs: 5 * 60_000 })
    if (!pushed.ok) {
      step('push', 'failed', pushed.tail.split('\n').slice(-3).join(' '))
      throw new Error(`Pushing to ${release} failed (nothing was deployed). If someone pushed in the meantime, retry.\n${pushed.tail}`)
    }
    step('push', 'done', `${sha.slice(0, 7)} is on ${release}`, { sha })
  }
  // From here the change is in production's pipeline: it can no longer be cancelled, only rolled back.
  store.emit(req.id, 'deploy:pushed', { sha, practice })
  onPushed?.(sha)

  const files = changes(ws, `${sha}~1`).map((f) => f.file)
  const runInfo = practice ? await simulatePipeline(req, files, signal) : await watchPipeline({ req, config, sha })
  await checkProduction(req, config)
  return { sha, runUrl: runInfo?.url ?? null }
}

/** Reverts a shipped requirement: one revert commit, through the same checks and pipeline. */
export async function rollback({ req, config, signal }) {
  const ws = pathOf('build')
  const release = config.product.releaseBranch
  const step = (name, status, detail = '', extra = {}) => store.emit(req.id, 'deploy:step', { step: name, status, detail, rollback: true, ...extra })
  step('revert', 'running', `Reverting ${req.shippedSha.slice(0, 7)} on top of the latest ${release}`)
  const base = await refresh('build', config, { reqId: req.id, signal })
  const reverted = gitTry(ws, 'revert', '--no-edit', req.shippedSha)
  if (!reverted.ok) {
    gitTry(ws, 'revert', '--abort')
    step('revert', 'failed', 'Later changes depend on it')
    throw new Error(`Could not revert ${req.shippedSha.slice(0, 7)} cleanly: later changes touch the same code. Revert it by hand.`)
  }
  const files = changes(ws, base)
  await ensureInstalled(ws, config, { reqId: req.id, stage: 'rollback', signal })
  const checks = await runChecks({ reqId: req.id, stage: 'rollback', ws, config, files, signal })
  if (checks.some((c) => !c.ok)) throw new Error('Checks fail after the revert; nothing was pushed.')
  const sha = git(ws, 'rev-parse', 'HEAD')
  step('revert', 'done', `Revert commit ${sha.slice(0, 7)}`, { sha })
  step('push', 'running', `git push origin HEAD:${release}`)
  const pushed = await run(`git push origin HEAD:refs/heads/${release}`, { cwd: ws, timeoutMs: 5 * 60_000 })
  if (!pushed.ok) throw new Error(`Pushing the revert failed:\n${pushed.tail}`)
  step('push', 'done', `${sha.slice(0, 7)} is on ${release}`, { sha })
  await watchPipeline({ req, config, sha })
  await checkProduction(req, config)
  return { sha }
}

async function watchPipeline({ req, config, sha, ignore = new Set(), waiting = 'Waiting for GitHub Actions to pick up the push' }) {
  const step = (status, detail, extra = {}) => store.emit(req.id, 'deploy:step', { step: 'pipeline', status, detail, ...extra })
  const slug = githubSlug(sh('git', ['remote', 'get-url', 'origin'], { cwd: pathOf('build') }).stdout.trim())
  if (!hasCommand('gh') || !slug) {
    step('skipped', 'Install and log in to the GitHub CLI (`gh`) to watch the deploy here. Waiting 4 minutes instead.')
    await sleep(4 * 60_000)
    return null
  }
  const workflow = config.product.deployWorkflow
  step('running', waiting)
  let runId = null
  for (let i = 0; i < 36 && !runId; i++) {
    runId = runsFor(slug, config, sha).find((id) => !ignore.has(id)) ?? null
    if (!runId) await sleep(5000)
  }
  if (!runId) {
    step('failed', 'No deploy run started for this commit')
    throw new Error(`GitHub Actions did not start "${workflow}" for ${sha.slice(0, 7)} within 3 minutes. Check the Actions tab on GitHub.`)
  }
  let last = ''
  const deadline = Date.now() + 45 * 60_000
  for (;;) {
    const r = sh('gh', ['run', 'view', String(runId), '--repo', slug, '--json', 'status,conclusion,url,jobs'], { allowFail: true })
    if (r.ok) {
      const v = JSON.parse(r.stdout)
      const view = {
        url: v.url,
        status: v.status,
        conclusion: v.conclusion,
        jobs: (v.jobs ?? []).map((j) => ({
          name: j.name,
          status: j.status,
          conclusion: j.conclusion,
          url: j.url,
          seconds: j.startedAt && j.completedAt && !j.completedAt.startsWith('0001') ? Math.round((Date.parse(j.completedAt) - Date.parse(j.startedAt)) / 1000) : null,
          steps: (j.steps ?? []).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion })),
        })),
      }
      const key = JSON.stringify(view)
      if (key !== last) {
        last = key
        store.emit(req.id, 'gh:run', view)
      }
      if (v.status === 'completed') {
        if (v.conclusion !== 'success') {
          const failed = view.jobs.filter((j) => j.conclusion === 'failure').map((j) => j.name)
          step('failed', `${failed.join(', ') || 'The workflow'} failed`, { url: v.url })
          throw new Error(`The deploy workflow failed (${failed.join(', ') || v.conclusion}). Production keeps the previous version only if the failure came before its deploy step: check ${v.url}`)
        }
        step('done', 'GitHub Actions deployed it', { url: v.url })
        return view
      }
    }
    if (Date.now() > deadline) throw new Error(`The deploy is still running after 45 minutes: ${last ? JSON.parse(last).url : ''}`)
    await sleep(6000)
  }
}

/** Deploy workflow runs for a commit, newest first. */
function runsFor(slug, config, sha) {
  const r = sh('gh', ['run', 'list', '--repo', slug, '--workflow', config.product.deployWorkflow, '--branch', config.product.releaseBranch, '--limit', '30', '--json', 'databaseId,headSha'], { allowFail: true })
  return r.ok ? JSON.parse(r.stdout || '[]').filter((x) => x.headSha === sha).map((x) => x.databaseId) : []
}

/**
 * Runs the deploy workflow again (its manual trigger) for what is on the release branch now,
 * after a pipeline failed for a reason outside the code: a Vercel hiccup, a missing secret, a
 * blocked commit author. Nothing is pushed.
 */
export async function redeploy({ req, config }) {
  const ws = pathOf('build')
  const release = config.product.releaseBranch
  const workflow = config.product.deployWorkflow
  const slug = githubSlug(git(ws, 'remote', 'get-url', 'origin'))
  if (!hasCommand('gh') || !slug) throw new Error('Redeploying needs the GitHub CLI (gh), logged in.')
  const fetched = await run('git fetch --quiet origin', { cwd: ws, timeoutMs: 5 * 60_000 })
  if (!fetched.ok) throw new Error(`Could not fetch from GitHub:\n${fetched.tail}`)
  const head = git(ws, 'rev-parse', `origin/${release}`)
  // Vercel checks the newest commit's author; a run for a commit it refuses would only fail again.
  const author = git(ws, 'log', '-1', '--format=%an <%ae>', head)
  if (!isRealEmail(author.replace(/^.*<|>$/g, ''))) {
    throw new Error(`The newest commit on ${release} (${head.slice(0, 7)}) is authored by ${author}, and Vercel refuses to deploy it. Push a commit authored by you on top first (for example: git commit --allow-empty -m "Redeploy"), then press Redeploy.`)
  }
  const deploys = req.spec?.deploys ?? []
  const target = deploys.length === 1 ? deploys[0] : 'both'
  const ignore = new Set(runsFor(slug, config, head))
  const started = sh('gh', ['workflow', 'run', workflow, '--repo', slug, '--ref', release, '-f', `target=${target}`], { allowFail: true })
  if (!started.ok) throw new Error(`Could not start ${workflow}:\n${started.stderr || started.stdout}`)
  const view = await watchPipeline({ req, config, sha: head, ignore, waiting: `Started ${workflow} again (${target}) for ${head.slice(0, 7)}, the head of ${release}` })
  await checkProduction(req, config)
  return { sha: head, runUrl: view?.url ?? null }
}

/** A stand-in pipeline for practice runs, shaped like the real workflow. */
async function simulatePipeline(req, files, signal) {
  const api = files.some((f) => f.startsWith('backend/'))
  const frontend = files.some((f) => !f.startsWith('backend/') && !f.startsWith('docs/') && !f.endsWith('.md'))
  const jobs = [
    { name: 'What changed', on: true },
    { name: 'Check API', on: api },
    { name: 'Check frontend', on: frontend },
    { name: 'Deploy API', on: api },
    { name: 'Deploy frontend', on: frontend },
  ].map((j) => ({ name: j.name, status: j.on ? 'queued' : 'completed', conclusion: j.on ? null : 'skipped', on: j.on, steps: [] }))
  const emit = (status, conclusion) =>
    store.emit(req.id, 'gh:run', { url: null, practice: true, status, conclusion, jobs: jobs.map(({ on, ...j }) => j) })
  store.emit(req.id, 'deploy:step', { step: 'pipeline', status: 'running', detail: 'Practice: a simulated GitHub Actions run' })
  emit('in_progress', null)
  for (const job of jobs.filter((j) => j.on)) {
    job.status = 'in_progress'
    emit('in_progress', null)
    await sleep(1800, signal)
    job.status = 'completed'
    job.conclusion = 'success'
    job.seconds = 2
    emit('in_progress', null)
  }
  emit('completed', 'success')
  store.emit(req.id, 'deploy:step', { step: 'pipeline', status: 'done', detail: 'Practice: simulated, nothing was deployed' })
  return null
}

/** Production must answer after the deploy. Read-only GET requests. */
async function checkProduction(req, config) {
  const { frontend, api, apiHealth } = config.product.production
  store.emit(req.id, 'deploy:step', { step: 'health', status: 'running', detail: 'Checking production answers' })
  const targets = [
    { name: 'API', url: `${api}${apiHealth}` },
    { name: 'Frontend', url: frontend },
  ]
  let allOk = true
  for (const t of targets) {
    let result = { code: 0, ms: 0 }
    for (let i = 0; i < 6; i++) {
      const started = Date.now()
      try {
        const res = await fetch(t.url, { signal: AbortSignal.timeout(15_000), redirect: 'follow' })
        result = { code: res.status, ms: Date.now() - started }
      } catch (e) {
        result = { code: 0, ms: Date.now() - started, error: e.message }
      }
      if (result.code === 200) break
      await sleep(10_000)
    }
    store.emit(req.id, 'health', { name: t.name, url: t.url, ...result, ok: result.code === 200 })
    allOk &&= result.code === 200
  }
  store.emit(req.id, 'deploy:step', { step: 'health', status: allOk ? 'done' : 'failed', detail: allOk ? 'Production answers' : 'Production is not answering' })
  if (!allOk) throw new Error('The deploy finished but production does not answer. Check the Vercel dashboard; you can roll back from here.')
}
