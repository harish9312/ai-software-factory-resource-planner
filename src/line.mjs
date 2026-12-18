// The assembly line. Two lanes, each doing one job at a time:
//   analysis lane  new requirements and PM replies → a spec waiting for approval
//   build lane     approved requirements → development → QA (rework loop) → deploy → production
// So the analyst can write the next spec while the developer builds the last one.
//
// A requirement's life:
//   analyzing → awaiting_approval ─approve→ queued → developing ⇄ qa → [ready_to_deploy] → deploying → shipped
//        ↑______ request changes ___|        └ reject → rejected       any stage → failed / cancelled
//   shipped → rolling_back → rolled_back
import { stopAgents } from './claude.mjs'
import { loadConfig } from './config.mjs'
import { gitTry, run } from './shell.mjs'
import { analyze } from './stations/analyze.mjs'
import { deploy, redeploy, rollback } from './stations/deploy.mjs'
import { develop } from './stations/develop.mjs'
import { qa } from './stations/qa.mjs'
import * as store from './store.mjs'
import { changes, diff, ensureInstalled, pathOf, refresh, startBranch } from './workspace.mjs'

const lanes = {
  analysis: { queue: [], current: null, controller: null },
  build: { queue: [], current: null, controller: null },
}
const LANE_OF = { analyze: 'analysis', build: 'build', deploy: 'build', redeploy: 'build', rollback: 'build' }
const watchers = new Set()
let stopping = false

/** The server is shutting down: stop what's running; it can be retried after a restart. */
export function stopAll() {
  stopping = true
  for (const lane of Object.values(lanes)) {
    if (!lane.current) continue
    stopAgents(lane.current.id)
    lane.controller?.abort()
  }
}

export const onChange = (fn) => (watchers.add(fn), () => watchers.delete(fn))
export function state() {
  const view = (l) => ({ current: l.current, queue: l.queue.map((j) => j.id) })
  return { analysis: view(lanes.analysis), build: view(lanes.build) }
}
const changed = () => watchers.forEach((fn) => fn(state()))

function enqueue(id, job) {
  const lane = lanes[LANE_OF[job]]
  if (lane.current?.id === id || lane.queue.some((j) => j.id === id)) return
  lane.queue.push({ id, job })
  changed()
  pump()
}

function pump() {
  for (const lane of Object.values(lanes)) {
    if (lane.current || !lane.queue.length) continue
    const next = lane.queue.shift()
    lane.current = next
    lane.controller = new AbortController()
    changed()
    work(next, lane.controller.signal).finally(() => {
      lane.current = null
      lane.controller = null
      changed()
      setImmediate(pump)
    })
  }
}

const set = (id, patch) => store.update(id, patch)
const stage = (id, name, stateName, extra = {}) => store.emit(id, 'stage', { stage: name, state: stateName, ...extra })

async function work({ id, job }, signal) {
  const config = loadConfig()
  let req = store.get(id)
  try {
    if (job === 'analyze') await analysisJob(req, config, signal)
    if (job === 'build') await buildJob(req, config, signal)
    if (job === 'deploy') await deployJob(store.get(id), config, signal)
    if (job === 'redeploy') await redeployJob(req, config)
    if (job === 'rollback') await rollbackJob(req, config, signal)
  } catch (e) {
    req = store.get(id)
    const stopped = signal.aborted && !stopping
    const where = req.stage
    if (job === 'rollback') {
      set(id, { status: 'shipped', stage: 'production', rollbackError: e.message })
      store.emit(id, 'failed', { stage: 'rollback', error: e.message })
      return
    }
    set(id, {
      status: stopped ? 'cancelled' : 'failed',
      failedStage: where,
      error: stopped ? 'Cancelled by the PM.' : stopping ? 'The factory was stopped while working on this. Retry to start again.' : e.message,
      retryable: !req.pushedSha,
    })
    store.emit(id, stopped ? 'cancelled' : 'failed', { stage: where, error: stopped ? 'Cancelled' : e.message })
    stage(id, where, 'failed', { error: e.message })
    if (req.mode === 'practice') dropBranch(req)
  }
}

async function analysisJob(req, config, signal) {
  set(req.id, { status: 'analyzing', stage: 'analysis', error: null })
  stage(req.id, 'analysis', 'start', { revision: req.revision + 1 })
  const { spec, revision, sessionId, base } = await analyze({ req, config, signal })
  set(req.id, {
    status: 'awaiting_approval',
    stage: 'approval',
    revision,
    spec: { title: spec.title, size: spec.size, decision: spec.decision, deploys: spec.deploys },
    sessions: { ...store.get(req.id).sessions, analyst: sessionId },
    analyzedAt: base,
  })
  store.emit(req.id, 'spec:ready', { revision, spec })
  stage(req.id, 'analysis', 'done', { revision })
}

async function buildJob(req, config, signal) {
  const id = req.id
  const spec = JSON.parse(store.read(id, `spec-${req.revision}.json`))
  const ws = pathOf('build')
  set(id, { status: 'developing', stage: 'development', attempt: 1, error: null, failedStage: null })
  stage(id, 'development', 'start', { attempt: 1, detail: 'Preparing the workspace' })
  store.log(id, 'info', 'Preparing the build workspace (latest code from GitHub, dependencies)')
  const base = await refresh('build', config, { reqId: id, signal })
  await ensureInstalled(ws, config, { reqId: id, stage: 'development', signal })
  for (const dep of spec.newDependencies ?? []) {
    store.log(id, 'info', `Installing ${dep.name} in ${dep.dir} (approved in the spec)`)
    const r = await run(`npm install --no-audit --no-fund ${JSON.stringify(dep.name)}`, { cwd: `${ws}/${dep.dir}`, signal })
    if (!r.ok) throw new Error(`Installing ${dep.name} failed:\n${r.tail}`)
  }
  const branch = `factory/${id.toLowerCase()}`
  startBranch(ws, branch, base)
  set(id, { branch, base })
  store.log(id, 'ok', `Working on branch ${branch} from ${config.product.releaseBranch} at ${base.slice(0, 7)}`)

  const max = 1 + config.line.maxReworkLoops
  let feedback = null
  let result = null
  for (let attempt = 1; attempt <= max; attempt++) {
    set(id, { status: 'developing', stage: 'development', attempt })
    if (attempt > 1) stage(id, 'development', 'start', { attempt })
    const dev = await develop({ req: store.get(id), config, spec, ws, attempt, feedback, signal })
    set(id, { sessions: { ...store.get(id).sessions, developer: dev.sessionId } })
    store.save(id, `dev-report-${attempt}.json`, dev.report)
    store.save(id, `diff-${attempt}.patch`, diff(ws, base))
    store.emit(id, 'dev:done', { attempt, report: dev.report, sha: dev.sha, files: changes(ws, base) })
    stage(id, 'development', 'done', { attempt })

    set(id, { status: 'qa', stage: 'qa' })
    stage(id, 'qa', 'start', { attempt })
    result = await qa({ req: store.get(id), config, spec, ws, base, attempt, report: dev.report, signal })
    store.emit(id, 'qa:done', { attempt, approved: result.approved, problems: result.problems, verdict: result.verdict ?? null })
    stage(id, 'qa', result.approved ? 'done' : 'failed', { attempt })
    if (result.approved) break
    feedback = result.problems
    store.emit(id, 'rework', { attempt, problems: feedback, last: attempt === max })
  }
  if (!result.approved) throw new Error(`QA did not pass after ${max} attempts. The last problems:\n${feedback.join('\n')}`)

  store.save(id, 'qa-verdict.json', result.verdict)
  set(id, { qaScore: result.verdict.score, releaseNotes: result.verdict.releaseNotes })
  if (loadConfig().deployMode === 'hold') {
    // read now, not at the start: switching to hold during a build still holds it
    set(id, { status: 'ready_to_deploy', stage: 'deploy' })
    store.log(id, 'ok', 'QA passed. Waiting for someone to press Deploy (deploy mode: hold).')
    return
  }
  await deployJob(store.get(id), config, signal)
}

async function deployJob(req, config, signal) {
  const id = req.id
  const spec = JSON.parse(store.read(id, `spec-${req.revision}.json`))
  const verdict = JSON.parse(store.read(id, 'qa-verdict.json'))
  set(id, { status: 'deploying', stage: 'deploy' })
  stage(id, 'deploy', 'start')
  const { sha, runUrl } = await deploy({
    req,
    config,
    branch: req.branch,
    spec,
    verdict,
    signal,
    onPushed: (pushedSha) => set(id, { pushedSha: req.mode === 'practice' ? null : pushedSha }),
  })
  stage(id, 'deploy', 'done')
  set(id, { status: 'shipped', stage: 'production', shippedSha: sha, runUrl, shippedAt: new Date().toISOString() })
  store.emit(id, 'shipped', { sha, runUrl, practice: req.mode === 'practice', production: config.product.production })
  dropBranch(store.get(id))
}

async function redeployJob(req, config) {
  const id = req.id
  set(id, { status: 'deploying', stage: 'deploy', error: null, failedStage: null })
  stage(id, 'deploy', 'start', { redeploy: true })
  const { sha, runUrl } = await redeploy({ req, config })
  stage(id, 'deploy', 'done')
  set(id, { status: 'shipped', stage: 'production', shippedSha: req.pushedSha, runUrl, shippedAt: new Date().toISOString() })
  store.emit(id, 'shipped', { sha: req.pushedSha, deployedHead: sha, runUrl, practice: false, production: config.product.production })
  dropBranch(store.get(id))
}

async function rollbackJob(req, config, signal) {
  set(req.id, { status: 'rolling_back', stage: 'production' })
  stage(req.id, 'rollback', 'start')
  const { sha } = await rollback({ req, config, signal })
  set(req.id, { status: 'rolled_back', rolledBackSha: sha, rolledBackAt: new Date().toISOString() })
  store.emit(req.id, 'rolled_back', { sha })
  stage(req.id, 'rollback', 'done')
}

/** The requirement's branch in the build workspace, once it's no longer needed. */
function dropBranch(req) {
  if (!req.branch) return
  const ws = pathOf('build')
  if (gitTry(ws, 'branch', '--show-current').stdout.trim() === req.branch) gitTry(ws, 'checkout', '--quiet', '--force', '--detach')
  gitTry(ws, 'branch', '-D', req.branch)
}

// ------------------------------------------------------------------ the PM's actions

const comment = (id, action, text) => {
  const req = store.get(id)
  const entry = { action, text: String(text ?? '').trim(), at: new Date().toISOString(), revision: req.revision }
  set(id, { comments: [...req.comments, entry] })
  store.emit(id, 'pm:action', entry)
}

export function submit({ title, description, mode }) {
  const req = store.create({ title, description, mode: mode === 'practice' ? 'practice' : 'real' })
  enqueue(req.id, 'analyze')
  return req
}

export function act(id, action, text) {
  const req = store.get(id)
  if (!req) throw new Error('No such requirement.')
  const is = (...s) => s.includes(req.status)
  const refuse = (why) => {
    throw new Error(why)
  }
  switch (action) {
    case 'approve':
      if (!is('awaiting_approval')) refuse('Only a spec waiting for approval can be approved.')
      comment(id, 'approve', text)
      set(id, { status: 'queued', stage: 'development', approvedAt: new Date().toISOString() })
      return enqueue(id, 'build')
    case 'changes':
      if (!is('awaiting_approval', 'failed') || (req.status === 'failed' && req.failedStage !== 'analysis')) refuse('Changes can be requested on a spec waiting for approval.')
      if (!String(text ?? '').trim()) refuse('Say what should change.')
      comment(id, 'changes', text)
      set(id, { status: 'analyzing', stage: 'analysis' })
      return enqueue(id, 'analyze')
    case 'reject':
      if (is('shipped', 'rolled_back', 'rolling_back', 'deploying') || isRunning(id)) refuse('This requirement can no longer be rejected.')
      dequeue(id)
      comment(id, 'reject', text)
      set(id, { status: 'rejected' })
      return
    case 'cancel':
      if ((req.pushedSha && is('deploying')) || is('rolling_back')) refuse('It is already in production\'s pipeline; wait for it to finish, then roll back if needed.')
      if (dequeue(id)) {
        comment(id, 'cancel', text)
        set(id, { status: 'cancelled', error: 'Cancelled by the PM.' })
        return
      }
      if (!isRunning(id)) refuse('Nothing is running for this requirement.')
      comment(id, 'cancel', text)
      stopAgents(id)
      return laneOf(id)?.controller?.abort()
    case 'deploy':
      if (!is('ready_to_deploy')) refuse('Only a requirement that passed QA can be deployed.')
      comment(id, 'deploy', text)
      set(id, { status: 'deploying', stage: 'deploy' })
      return enqueue(id, 'deploy')
    case 'retry':
      if (!is('failed', 'cancelled') || req.pushedSha) refuse('Only a failed or cancelled requirement that never reached production can be retried.')
      comment(id, 'retry', text)
      if (!req.approvedAt) {
        set(id, { status: 'analyzing', stage: 'analysis', error: null })
        return enqueue(id, 'analyze')
      }
      set(id, { status: 'queued', stage: 'development', error: null })
      return enqueue(id, 'build')
    case 'redeploy':
      if (!is('failed') || !req.pushedSha || req.mode === 'practice') refuse('Only a requirement already pushed to the release branch, whose deploy failed, can be redeployed.')
      comment(id, 'redeploy', text)
      set(id, { status: 'deploying', stage: 'deploy', error: null })
      return enqueue(id, 'redeploy')
    case 'rollback':
      if (!is('shipped') || req.mode === 'practice' || !req.shippedSha) refuse('Only a requirement shipped to production can be rolled back.')
      comment(id, 'rollback', text)
      set(id, { status: 'rolling_back' })
      return enqueue(id, 'rollback')
    default:
      refuse('Unknown action.')
  }
}

const laneOf = (id) => Object.values(lanes).find((l) => l.current?.id === id)
const isRunning = (id) => Boolean(laneOf(id))
function dequeue(id) {
  for (const lane of Object.values(lanes)) {
    const i = lane.queue.findIndex((j) => j.id === id)
    if (i !== -1) {
      lane.queue.splice(i, 1)
      changed()
      return true
    }
  }
  return false
}

/** After a restart: queue what was waiting, and fail what was cut off mid-work. */
export function boot() {
  for (const req of store.list().reverse()) {
    if (req.status === 'analyzing') enqueue(req.id, 'analyze')
    else if (req.status === 'queued') enqueue(req.id, 'build')
    else if (['developing', 'qa', 'deploying', 'rolling_back'].includes(req.status)) {
      const pushed = Boolean(req.pushedSha)
      const error = pushed
        ? `The factory stopped while deploying ${req.pushedSha.slice(0, 7)}, which was already pushed. If GitHub Actions didn't finish deploying it, press Redeploy.`
        : 'The factory stopped while working on this. Retry to start the build again.'
      set(req.id, { status: req.status === 'rolling_back' ? 'shipped' : 'failed', failedStage: req.stage, error, retryable: !pushed })
      store.emit(req.id, 'failed', { stage: req.stage, error })
    }
  }
  // A cut-off build may have left the build workspace mid-rebase.
  gitTry(pathOf('build'), 'rebase', '--abort')
}
