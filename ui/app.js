'use strict'
// The factory's cockpit. Everything shown comes from the requirement's event log: the page
// loads it once, then applies live events from /api/stream as they arrive.
{
  // ---------------------------------------------------------------- helpers
  const $ = (s, el = document) => el.querySelector(s)
  const $$ = (s, el = document) => [...el.querySelectorAll(s)]
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
  const money = (n) => `$${(n || 0).toFixed(2)}`
  const clock = (ms) => {
    const s = Math.max(0, Math.round(ms / 1000))
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    return `${h ? `${h}:` : ''}${String(m).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`
  }
  const timeOf = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const ago = (iso) => {
    const m = Math.round((Date.now() - Date.parse(iso)) / 60000)
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })
  }
  async function api(path, body) {
    const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { data })
    return data
  }

  // Claude streams JSON a few characters at a time; close what's open so it can be shown as it's written.
  function partialJson(text) {
    let s = text.trim()
    for (let i = 0; i < 10 && s; i++) {
      try {
        return JSON.parse(closeJson(s))
      } catch {
        const cut = Math.max(s.lastIndexOf(','), s.lastIndexOf('{'), s.lastIndexOf('['))
        if (cut <= 0) return null
        s = s[cut] === ',' ? s.slice(0, cut) : s.slice(0, cut + 1)
      }
    }
    return null
  }
  function closeJson(s) {
    const stack = []
    let inStr = false
    let escNext = false
    for (const ch of s) {
      if (inStr) {
        if (escNext) escNext = false
        else if (ch === '\\') escNext = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') inStr = true
      else if (ch === '{') stack.push('}')
      else if (ch === '[') stack.push(']')
      else if (ch === '}' || ch === ']') stack.pop()
    }
    let out = s
    if (inStr) out = (escNext ? out.slice(0, -1) : out) + '"'
    out = out.replace(/\s*,\s*$/, '').replace(/:\s*$/, ': null')
    return out + stack.reverse().join('')
  }

  // ---------------------------------------------------------------- vocabulary
  const STAGES = [
    { key: 'requirement', name: 'Requirement', who: 'you' },
    { key: 'analysis', name: 'Analysis', who: 'AI analyst', ai: true },
    { key: 'approval', name: 'Approval', who: 'you' },
    { key: 'development', name: 'Development', who: 'AI developer', ai: true },
    { key: 'qa', name: 'QA', who: 'tests + AI QA', ai: true },
    { key: 'deploy', name: 'Deploy', who: 'GitHub Actions' },
    { key: 'production', name: 'Live', who: 'production' },
  ]
  const STATUS = {
    analyzing: ['Analyzing', 'run'],
    awaiting_approval: ['Needs your approval', 'you'],
    queued: ['Approved, waiting to build', 'run'],
    developing: ['In development', 'run'],
    qa: ['In QA', 'run'],
    ready_to_deploy: ['Ready to deploy', 'you'],
    deploying: ['Deploying', 'run'],
    shipped: ['Live in production', 'good'],
    rolling_back: ['Rolling back', 'run'],
    rolled_back: ['Rolled back', ''],
    failed: ['Failed', 'bad'],
    cancelled: ['Cancelled', ''],
    rejected: ['Rejected', ''],
  }
  const RUNNING = new Set(['analyzing', 'queued', 'developing', 'qa', 'deploying', 'rolling_back'])
  const statusOf = (r) => (r.status === 'shipped' && r.mode === 'practice' ? ['Practice complete', 'good'] : STATUS[r.status] ?? [r.status, ''])
  const pill = (r) => {
    const [label, cls] = statusOf(r)
    return `<span class="pill ${cls}">${esc(label)}</span>`
  }

  /** done / now / you / bad / '' for each of the 7 stages. */
  function stageStates(r) {
    const at = { analyzing: 1, awaiting_approval: 2, queued: 3, developing: 3, qa: 4, ready_to_deploy: 5, deploying: 5, shipped: 7, rolling_back: 6, rolled_back: 7 }
    const failedAt = { analysis: 1, approval: 2, development: 3, qa: 4, deploy: 5, production: 6 }
    let i = at[r.status]
    let mark = r.status === 'awaiting_approval' || r.status === 'ready_to_deploy' ? 'you' : 'now'
    if (['failed', 'cancelled', 'rejected'].includes(r.status)) {
      i = failedAt[r.failedStage ?? r.stage] ?? 1
      mark = r.status === 'failed' ? 'bad' : 'stop'
    }
    return STAGES.map((_, k) => (k < i ? 'done' : k === i ? mark : ''))
  }

  // ---------------------------------------------------------------- state
  const S = {
    state: null,
    reqs: new Map(),
    selected: null,
    vm: null,
    panel: null, // null = follow the requirement's current stage
    lanes: null,
    prod: null,
    diffs: {},
    draft: '',
    showChanges: false,
    attemptView: {},
  }

  // ---------------------------------------------------------------- the event reducer
  function newVm(req) {
    return { req, n: 0, cursor: { attempt: 1, revision: 1 }, agents: {}, revisions: {}, attempts: {}, checks: {}, deploy: { steps: {}, run: null, health: [], pushed: null }, pm: [], feed: [], logs: [] }
  }
  const attemptOf = (vm, a) => (vm.attempts[a] ??= { n: a, files: null, report: null, sha: null, scope: null, qa: null, rework: null })

  function apply(vm, e) {
    if (e.n <= vm.n) return null
    vm.n = e.n
    const c = vm.cursor
    switch (e.type) {
      case 'req:created':
      case 'req:updated':
        vm.req = e.req
        break
      case 'stage':
        if (e.state === 'start') {
          if (e.attempt) c.attempt = e.attempt
          if (e.revision) c.revision = e.revision
          c.stage = e.stage
        }
        break
      case 'agent:start': {
        const a = { label: e.label, stage: e.stage, model: e.model, effort: e.effort, resumed: e.resumed, start: e.t, items: [], todos: null, json: '', phase: 'reading', done: false }
        vm.agents[e.label] = a
        break
      }
      case 'agent:phase': {
        const a = vm.agents[e.label]
        if (a) a.phase = e.phase
        break
      }
      case 'agent:text': {
        const a = vm.agents[e.label]
        if (!a) break
        a.phase = 'writing'
        const last = a.items.at(-1)
        if (last?.kind === 'text') last.text += e.text
        else a.items.push({ kind: 'text', text: e.text })
        break
      }
      case 'agent:json': {
        const a = vm.agents[e.label]
        if (a) {
          a.json += e.text
          a.phase = 'answering'
        }
        break
      }
      case 'agent:tool': {
        const a = vm.agents[e.label]
        if (a && e.name !== 'TodoWrite') a.items.push({ kind: 'tool', ...e })
        if (a) a.phase = 'working'
        break
      }
      case 'agent:result': {
        const a = vm.agents[e.label]
        const item = a?.items.find((x) => x.toolId === e.toolId)
        if (item) item.result = { ok: e.ok, output: e.output }
        break
      }
      case 'agent:todo': {
        const a = vm.agents[e.label]
        if (a) a.todos = e.todos
        break
      }
      case 'agent:end': {
        const a = vm.agents[e.label]
        if (a) Object.assign(a, { done: true, ok: e.ok, costUsd: e.costUsd, seconds: e.seconds, turns: e.turns, end: e.t })
        break
      }
      case 'spec:ready':
        vm.revisions[e.revision] = { spec: e.spec, at: e.t }
        break
      case 'pm:action':
        vm.pm.push(e)
        break
      case 'check:start': {
        const key = e.stage === 'qa' ? `qa:${c.attempt}` : e.stage
        const list = (vm.checks[key] ??= [])
        list.push({ id: e.checkId, name: e.name, cmd: e.cmd, state: 'run', start: e.t, line: '' })
        break
      }
      case 'check:progress': {
        const ck = Object.values(vm.checks).flat().findLast((x) => x.id === e.checkId && x.state === 'run')
        if (ck) ck.line = e.line
        break
      }
      case 'check:end': {
        const ck = Object.values(vm.checks).flat().findLast((x) => x.id === e.checkId && x.state === 'run')
        if (ck) Object.assign(ck, { state: e.ok ? 'ok' : 'bad', seconds: e.seconds, summary: e.summary, tail: e.tail })
        break
      }
      case 'check:skip': {
        const key = e.stage === 'qa' ? `qa:${c.attempt}` : e.stage
        ;(vm.checks[key] ??= []).push({ id: `skip:${e.target}`, name: `${e.target === 'api' ? 'API' : 'Frontend'} checks`, state: 'skip', summary: `Skipped: ${e.reason}` })
        break
      }
      case 'dev:done':
        Object.assign(attemptOf(vm, e.attempt), { report: e.report, files: e.files, sha: e.sha })
        break
      case 'qa:files':
        attemptOf(vm, e.attempt).files = e.files
        break
      case 'qa:scope':
        attemptOf(vm, e.attempt).scope = e.problems
        break
      case 'qa:done':
        attemptOf(vm, e.attempt).qa = { approved: e.approved, problems: e.problems, verdict: e.verdict }
        break
      case 'rework':
        attemptOf(vm, e.attempt).rework = e
        break
      case 'deploy:step': {
        const D = c.stage === 'rollback' ? (vm.rollback ??= { steps: {}, run: null, health: [] }) : vm.deploy
        D.steps[e.step] = { ...(D.steps[e.step] ?? {}), ...e }
        break
      }
      case 'deploy:pushed':
        vm.deploy.pushed = e
        break
      case 'gh:run':
        ;(c.stage === 'rollback' ? vm.rollback : vm.deploy).run = e
        break
      case 'health': {
        const D = c.stage === 'rollback' ? vm.rollback : vm.deploy
        D.health = [...D.health.filter((h) => h.name !== e.name), e]
        break
      }
      case 'shipped':
        vm.deploy.shipped = e
        break
      case 'log':
        vm.logs.push(e)
        break
      case 'failed':
      case 'cancelled':
        // an agent killed mid-run never reports its end
        for (const a of Object.values(vm.agents)) if (!a.done) Object.assign(a, { done: true, ok: false, end: e.t })
        break
    }
    const f = feedItem(vm, e)
    if (f) {
      vm.feed.push(f)
      if (vm.feed.length > 600) vm.feed.shift()
    }
    return f
  }

  /** One line in the right-hand activity feed, or null. */
  function feedItem(vm, e) {
    const L = (cls, icon, text) => ({ t: e.t, cls, icon, text })
    const who = (label) => (label?.startsWith('analyst') ? 'Analyst' : label?.startsWith('developer') ? 'Developer' : 'QA')
    switch (e.type) {
      case 'req:created':
        return L('stage', '✎', `Requirement ${e.req.id} created`)
      case 'stage':
        if (e.state === 'start') return L('stage', '▸', `${STAGES.find((s) => s.key === e.stage)?.name ?? e.stage}${e.attempt > 1 ? ` · attempt ${e.attempt}` : ''}${e.revision > 1 ? ` · revision ${e.revision}` : ''}`)
        if (e.state === 'failed') return L('bad', '✕', `${e.stage} failed`)
        return null
      case 'agent:start':
        return L('ai', '◆', `${who(e.label)} started${e.resumed ? ' (continuing its session)' : ''}`)
      case 'agent:tool':
        return e.name === 'TodoWrite' ? L('ai tool', '☰', 'Updated the plan') : L('tool', '·', e.summary)
      case 'agent:end':
        return L(e.ok ? 'ok' : 'bad', e.ok ? '✓' : '✕', `${who(e.label)} finished in ${clock(e.seconds * 1000)} · ${money(e.costUsd)}`)
      case 'spec:ready':
        return L('you', '◉', `Spec v${e.revision} ready for your approval`)
      case 'pm:action':
        return L('you', '◉', `You: ${e.action}${e.text ? ` · "${e.text.slice(0, 80)}"` : ''}`)
      case 'check:end': {
        const ck = Object.values(vm.checks).flat().findLast((x) => x.id === e.checkId)
        return L(e.ok ? 'ok' : 'bad', e.ok ? '✓' : '✕', `${ck?.name ?? e.checkId} · ${e.seconds}s`)
      }
      case 'qa:done':
        return L(e.approved ? 'ok' : 'bad', e.approved ? '✓' : '✕', e.approved ? `QA passed${e.verdict ? ` · ${e.verdict.score}/10` : ''}` : `QA found ${e.problems.length} problem(s)`)
      case 'rework':
        return L('bad', '↺', e.last ? 'Out of rework attempts' : `Sent back to the developer (attempt ${e.attempt + 1} next)`)
      case 'deploy:step':
        return e.status === 'running' ? null : L(e.status === 'failed' ? 'bad' : 'ok', e.status === 'failed' ? '✕' : e.status === 'skipped' ? '–' : '✓', `${e.step}: ${e.detail}`)
      case 'gh:run':
        return e.status === 'completed' ? L(e.conclusion === 'success' ? 'ok' : 'bad', '⚙', `GitHub Actions: ${e.conclusion}`) : null
      case 'health':
        return L(e.ok ? 'ok' : 'bad', e.ok ? '✓' : '✕', `${e.name} answered ${e.code || 'nothing'} (${e.ms} ms)`)
      case 'shipped':
        return L('ok stage', '★', e.practice ? 'Practice complete' : `Live in production · ${e.sha.slice(0, 7)}`)
      case 'failed':
        return L('bad stage', '✕', `Failed: ${e.error.split('\n')[0].slice(0, 140)}`)
      case 'cancelled':
        return L('bad', '■', 'Cancelled')
      case 'rolled_back':
        return L('ok stage', '↶', `Rolled back with ${e.sha.slice(0, 7)}`)
      case 'log':
        return L(e.level === 'ok' ? 'ok' : e.level === 'fail' ? 'bad' : '', e.level === 'ok' ? '✓' : e.level === 'warn' ? '!' : '·', e.msg)
      default:
        return null
    }
  }

  // ---------------------------------------------------------------- rendering: board
  function renderBoard() {
    const all = [...S.reqs.values()].sort((a, b) => b.number - a.number)
    const groups = [
      { name: 'Needs you', cls: 'attention', items: all.filter((r) => ['awaiting_approval', 'ready_to_deploy', 'failed'].includes(r.status)) },
      { name: 'In the line', items: all.filter((r) => RUNNING.has(r.status)) },
      { name: 'Shipped', items: all.filter((r) => ['shipped', 'rolled_back'].includes(r.status)) },
      { name: 'Closed', items: all.filter((r) => ['rejected', 'cancelled'].includes(r.status)) },
    ]
    $('#board').innerHTML = all.length
      ? groups
          .filter((g) => g.items.length)
          .map(
            (g) => `<section class="group ${g.cls ?? ''}"><h3>${g.name}<span>${g.items.length}</span></h3>${g.items
              .map((r) => {
                const st = stageStates(r)
                return `<button class="card ${S.selected === r.id ? 'sel' : ''}" data-open="${r.id}" type="button">
                  <span class="id"><span>${r.id}${r.mode === 'practice' ? ' · practice' : ''}</span><span>${ago(r.updatedAt)}</span></span>
                  <span class="t">${esc(r.title)}</span>
                  <span class="mini">${st.map((s) => `<i class="${s === 'stop' ? '' : s}"></i>`).join('')}</span>
                </button>`
              })
              .join('')}</section>`,
          )
          .join('')
      : '<p class="empty">No requirements yet.</p>'
  }

  function renderLanes() {
    const l = S.lanes
    if (!l) return
    const one = (name, lane) => {
      const cur = lane.current
      const waiting = lane.queue.length ? ` · ${lane.queue.length} waiting` : ''
      return `<div class="lane ${cur ? 'busy' : ''}"><b>${name}</b><span>${cur ? `${cur.id} · ${{ analyze: 'analyzing', build: 'building', deploy: 'deploying', redeploy: 'redeploying', rollback: 'rolling back' }[cur.job]}${waiting}` : `idle${waiting}`}</span></div>`
    }
    $('#lanes').innerHTML = one('Analyst', l.analysis) + one('Build line', l.build)
  }

  // ---------------------------------------------------------------- rendering: detail
  const autoPanel = (r) =>
    ({ analyzing: 'analysis', awaiting_approval: 'analysis', queued: 'development', developing: 'development', qa: 'qa', ready_to_deploy: 'deploy', deploying: 'deploy', shipped: 'deploy', rolling_back: 'deploy', rolled_back: 'deploy' })[r.status] ??
    ({ analysis: 'analysis', approval: 'analysis', development: 'development', qa: 'qa', deploy: 'deploy', production: 'deploy' })[r.failedStage ?? r.stage] ??
    'requirement'

  function renderDetail() {
    const el = $('#detail')
    if (!S.vm) {
      el.innerHTML = welcome()
      return
    }
    // keep what the user has open, typed or scrolled
    const open = new Set($$('details[data-k]', el).filter((d) => d.open).map((d) => d.dataset.k))
    const closed = new Set($$('details[data-k]', el).filter((d) => !d.open).map((d) => d.dataset.k))
    const scrolls = Object.fromEntries($$('[data-scroll]', el).map((s) => [s.dataset.scroll, { top: s.scrollTop, atEnd: s.scrollTop + s.clientHeight >= s.scrollHeight - 30 }]))
    const focused = document.activeElement?.id
    const draft = $('#changesText')?.value
    if (draft !== undefined) S.draft = draft

    const r = S.vm.req
    const panel = S.panel ?? autoPanel(r)
    el.innerHTML = `${header(r)}${rail(r, panel)}${banner(r)}${tabs(panel)}<div id="panel">${PANELS[panel](S.vm)}</div>`

    for (const d of $$('details[data-k]', el)) {
      if (open.has(d.dataset.k)) d.open = true
      if (closed.has(d.dataset.k)) d.open = false
    }
    for (const s of $$('[data-scroll]', el)) {
      const prev = scrolls[s.dataset.scroll]
      s.scrollTop = !prev || prev.atEnd ? s.scrollHeight : prev.top
    }
    if ($('#changesText')) $('#changesText').value = S.draft
    if (focused && $(`#${focused}`)) $(`#${focused}`).focus()
  }

  function header(r) {
    const end = ['shipped', 'rolled_back', 'rejected', 'cancelled', 'failed'].includes(r.status) ? Date.parse(r.updatedAt) : null
    return `<div class="dhead">
      <div class="ttl"><div class="rid"><span>${r.id}</span>${pill(r)}${r.mode === 'practice' ? '<span class="tag">practice: nothing is pushed</span>' : ''}${r.spec?.size ? `<span class="tag">size ${r.spec.size}</span>` : ''}</div><h1>${esc(r.title)}</h1></div>
      <div class="stats">
        <div><small>Elapsed</small><b ${end ? '' : `data-since="${Date.parse(r.createdAt)}"`}>${clock((end ?? Date.now()) - Date.parse(r.createdAt))}</b></div>
        <div><small>AI cost</small><b>${money(r.costUsd)}</b></div>
        ${r.qaScore ? `<div><small>QA score</small><b>${r.qaScore}/10</b></div>` : ''}
      </div>
    </div>`
  }

  function rail(r, panel) {
    const st = stageStates(r)
    const lit = st.lastIndexOf('done')
    const vm = S.vm
    const reworks = Object.values(vm.attempts).filter((a) => a.rework).length
    const sub = {
      requirement: 'you',
      analysis: r.revision > 1 ? `AI · spec v${r.revision}` : 'AI analyst',
      approval: r.status === 'awaiting_approval' ? 'waiting for you' : r.approvedAt ? 'approved' : 'you',
      development: r.attempt > 1 ? `AI · attempt ${r.attempt}` : 'AI developer',
      qa: 'tests + AI QA',
      deploy: r.status === 'ready_to_deploy' ? 'waiting for a click' : 'GitHub Actions',
      production: r.status === 'shipped' ? (r.mode === 'practice' ? 'practice' : 'live') : r.status === 'rolled_back' ? 'rolled back' : 'production',
    }
    const mapTo = { requirement: 'requirement', analysis: 'analysis', approval: 'analysis', development: 'development', qa: 'qa', deploy: 'deploy', production: 'deploy' }
    return `<nav class="rail" aria-label="Stages">
      <div class="loop ${reworks ? 'on' : ''}" style="left:${(3.5 / 7) * 100}%;width:${(1 / 7) * 100}%"><span>${reworks ? `rework ×${reworks}` : 'rework loop'}</span></div>
      <div class="fill" style="width:${lit > 0 ? (lit / 7) * 100 : 0}%"></div>
      <ol>${STAGES.map((s, i) => {
        const state = st[i] === 'stop' ? 'bad' : st[i]
        const glyph = st[i] === 'done' ? '✓' : st[i] === 'bad' ? '✕' : st[i] === 'stop' ? '■' : i + 1
        return `<li class="${state} ${s.ai ? 'ai' : ''} ${s.key === panel ? 'sel' : ''}"><button type="button" data-panel="${mapTo[s.key]}"><span class="dot">${glyph}</span><span class="lbl">${s.name}</span><span class="sub">${esc(sub[s.key])}</span></button></li>`
      }).join('')}</ol>
    </nav>`
  }

  function banner(r) {
    const lanes = S.lanes
    const busy = lanes && [lanes.analysis.current, lanes.build.current].find((c) => c && c.id !== r.id)
    switch (r.status) {
      case 'awaiting_approval': {
        const spec = S.vm.revisions[r.revision]?.spec
        const note = spec?.decision === 'needs_clarification' ? 'The analyst has questions (see the spec). Answer them with "Request changes", or approve to build on its stated assumptions.' : spec?.decision === 'not_feasible' ? 'The analyst thinks this can\'t be done as asked. Read why, then reply or reject.' : 'Read the spec below. Approving starts development; when QA passes it ships to production' + (S.state?.settings.deployMode === 'hold' ? ' after you press Deploy.' : ' by itself.')
        return `<section class="banner you"><h3>Your approval is needed: spec v${r.revision}</h3><p>${esc(note)}</p>
          ${S.showChanges ? `<textarea id="changesText" placeholder="What should change, or your answers to the questions"></textarea>` : ''}
          <div class="row">
            ${S.showChanges ? '<button class="btn primary" data-act="changes" type="button">Send to the analyst</button><button class="btn ghost" data-toggle-changes type="button">Back</button>' : `<button class="btn good" data-act="approve" type="button">Approve and build</button><button class="btn" data-toggle-changes type="button">Request changes</button><button class="btn danger" data-act="reject" type="button">Reject</button>`}
          </div></section>`
      }
      case 'ready_to_deploy':
        return `<section class="banner you"><h3>QA passed. Ship it to production?</h3><p>${esc(r.releaseNotes ?? '')}</p><div class="row"><button class="btn good" data-act="deploy" type="button">Deploy to production</button><button class="btn danger" data-act="reject" type="button">Don't ship</button></div></section>`
      case 'failed': {
        const release = S.state?.product.releaseBranch ?? 'the release branch'
        const pushed = r.pushedSha && r.mode !== 'practice'
        return `<section class="banner bad"><h3>Stopped at ${esc(r.failedStage ?? r.stage)}</h3>${pushed ? `<p>The change (<code>${esc(r.pushedSha.slice(0, 7))}</code>) is on ${esc(release)}, but its deploy didn't finish. Fix what the run reports, then run the deploy workflow again. Nothing new is pushed.</p>` : ''}<pre>${esc(r.error ?? '')}</pre><div class="row">${pushed ? `<button class="btn primary" data-act="redeploy" type="button">Redeploy</button>${r.runUrl || S.vm.deploy.run?.url ? `<a class="btn" href="${esc(r.runUrl || S.vm.deploy.run.url)}" target="_blank" rel="noopener">The run on GitHub ↗</a>` : ''}` : ''}${r.retryable !== false ? '<button class="btn primary" data-act="retry" type="button">Retry</button>' : ''}${r.pushedSha ? '' : '<button class="btn danger" data-act="reject" type="button">Close it</button>'}</div></section>`
      }
      case 'cancelled':
        return `<section class="banner"><h3>Cancelled</h3><p>Nothing reached production.</p><div class="row"><button class="btn" data-act="retry" type="button">Start again</button></div></section>`
      case 'rejected':
        return `<section class="banner"><h3>Rejected</h3><p>Closed without building.</p></section>`
      case 'queued':
        return `<section class="banner"><h3>Approved. Waiting for the build line</h3><p>${busy ? `${busy.id} is being built first.` : 'Starting…'}</p><div class="row"><button class="btn danger small" data-act="cancel" type="button">Cancel</button></div></section>`
      case 'shipped': {
        const p = S.state?.product.production
        if (r.mode === 'practice') return `<section class="banner good"><h3>Practice complete</h3><p>That was the whole line with canned AI and a pretend deploy. Nothing was pushed; production is untouched. Write a real requirement to do it for real.</p></section>`
        return `<section class="banner live"><h3>Live in production</h3><p>${esc(r.releaseNotes ?? '')}</p><div class="row"><a class="btn" href="${esc(p?.frontend)}" target="_blank" rel="noopener">Open the app ↗</a>${r.runUrl ? `<a class="btn" href="${esc(r.runUrl)}" target="_blank" rel="noopener">The deploy on GitHub ↗</a>` : ''}<code>${esc(r.shippedSha?.slice(0, 7))}</code><button class="btn danger small" data-act="rollback" type="button">Roll back</button></div>${r.rollbackError ? `<pre>Rollback failed: ${esc(r.rollbackError)}</pre>` : ''}</section>`
      }
      case 'rolled_back':
        return `<section class="banner"><h3>Rolled back</h3><p>Reverted by ${esc(r.rolledBackSha?.slice(0, 7))} and redeployed.</p></section>`
      default:
        if (!RUNNING.has(r.status)) return ''
        return `<section class="banner"><div class="row"><span class="spin"></span><b>${esc(activityLine(r))}</b>${(r.pushedSha && r.status === 'deploying') || r.status === 'rolling_back' ? '<span class="hint" style="margin-left:auto">Already in production\'s pipeline: it can no longer be cancelled.</span>' : '<button class="btn danger small" data-act="cancel" type="button" style="margin-left:auto">Cancel</button>'}</div></section>`
    }
  }

  function activityLine(r) {
    const a = Object.values(S.vm.agents).findLast((x) => !x.done)
    if (a) return { analysis: 'The analyst is reading the code', development: 'The developer is writing the change', qa: 'QA is reviewing the change' }[a.stage] ?? 'Claude is working'
    const ck = Object.values(S.vm.checks).flat().findLast((c) => c.state === 'run')
    if (ck) return `Running ${ck.name}`
    return { analyzing: 'Waiting for the analyst', developing: 'Preparing the workspace', qa: 'Running QA', deploying: 'Deploying', rolling_back: 'Rolling back' }[r.status] ?? 'Working'
  }

  function tabs(panel) {
    const a = S.vm.attempts
    const failedQa = Object.values(a).some((x) => x.qa && !x.qa.approved)
    const t = [
      ['requirement', 'Requirement'],
      ['analysis', `Spec${S.vm.req.revision > 1 ? ` v${S.vm.req.revision}` : ''}`],
      ['development', 'Development'],
      ['qa', `QA${failedQa ? ' <span class="bad">↺</span>' : ''}`],
      ['deploy', 'Deploy'],
    ]
    return `<div class="tabs" role="tablist">${t.map(([k, label]) => `<button class="${k === panel ? 'on' : ''}" data-panel="${k}" type="button" role="tab">${label}</button>`).join('')}${S.panel ? '<button data-panel="" type="button" title="Show whatever is happening now">● Follow live</button>' : ''}</div>`
  }

  // ---------------------------------------------------------------- panels
  const PANELS = {
    requirement(vm) {
      const r = vm.req
      return `<section class="panel"><h2>What was asked</h2><p class="lead">${r.mode === 'practice' ? 'Practice requirement' : 'Real requirement'} · created ${ago(r.createdAt)}</p><p class="prose">${esc(r.description)}</p>
        ${vm.pm.length ? `<div class="sec"><h4>Your decisions and replies</h4><ul class="plain">${vm.pm.map((c) => `<li><b>${esc(c.action)}</b> (spec v${c.revision}, ${timeOf(c.t)})${c.text ? `: ${esc(c.text)}` : ''}</li>`).join('')}</ul></div>` : ''}
      </section>`
    },

    analysis(vm) {
      const revs = Object.keys(vm.revisions).map(Number)
      const current = vm.req.revision
      const runningAgent = Object.values(vm.agents).findLast((a) => a.stage === 'analysis' && !a.done)
      const show = S.attemptView.analysis ?? (runningAgent ? null : current)
      let html = ''
      if (revs.length > 1 || runningAgent) html += `<div class="tabs">${revs.map((n) => `<button class="${show === n ? 'on' : ''}" data-view="analysis:${n}" type="button">Spec v${n}</button>`).join('')}${runningAgent ? `<button class="${show === null ? 'on' : ''}" data-view="analysis:" type="button">● Writing v${revs.length + 1}</button>` : ''}</div>`
      if (show === null && runningAgent) {
        const live = partialJson(runningAgent.json) ?? {}
        return `${html}<section class="panel"><h2>The analyst is reading the code</h2><p class="lead">Claude reads the repository (read-only) to work out exactly what has to change, then writes the spec. You'll approve it before anything is built.</p>${agentBlock(runningAgent, { short: true })}${Object.keys(live).length ? specView(live, true) : ''}</section>`
      }
      const rev = vm.revisions[show]
      if (!rev) return `${html}<section class="panel"><h2>Spec</h2><p class="lead">${vm.req.status === 'analyzing' ? 'Waiting for the analyst lane…' : 'No spec yet.'}</p></section>`
      const agent = vm.agents[`analyst-r${show}`]
      return `${html}<section class="panel"><h2>Spec v${show}${show !== current ? ' <span class="tag">older version</span>' : ''}</h2>${specView(rev.spec)}
        ${agent ? `<details class="sec" data-k="howspec-${show}"><summary class="hint">How the analyst worked it out (${agent.items.filter((i) => i.kind === 'tool').length} steps, ${money(agent.costUsd)})</summary>${agentBlock(agent, { short: true })}</details>` : ''}</section>`
    },

    development(vm) {
      const n = Math.max(Object.keys(vm.attempts).length, vm.req.attempt || 1)
      const sel = S.attemptView.development ?? Math.max(1, vm.req.attempt || 1)
      const agent = vm.agents[`developer-${sel}`]
      const at = vm.attempts[sel]
      const setup = vm.checks.development
      let html = n > 1 ? `<div class="tabs">${Array.from({ length: n }, (_, i) => i + 1).map((k) => `<button class="${k === sel ? 'on' : ''}" data-view="development:${k}" type="button">Attempt ${k}${vm.attempts[k]?.rework ? ' <span class="bad">↺</span>' : ''}</button>`).join('')}</div>` : ''
      if (sel > 1 && vm.attempts[sel - 1]?.rework) html += reworkBox(vm.attempts[sel - 1].rework, true)
      if (!agent) {
        return `${html}<section class="panel"><h2>Development</h2><p class="lead">${vm.req.status === 'queued' ? 'Approved, waiting for the build line.' : ['developing'].includes(vm.req.status) ? 'Preparing the workspace: the latest code from GitHub and its dependencies.' : 'Not started.'}</p>${setup ? checkList(setup) : ''}</section>`
      }
      return `${html}<div class="split" style="grid-template-columns:minmax(0,1.7fr) minmax(0,1fr)">
        <section class="panel"><h2>The developer at work</h2><p class="lead">Claude edits the code on its own branch and runs the project's checks. Every file it reads, every edit and every command appears here.</p>${agentBlock(agent)}</section>
        <div>
          <section class="panel"><h2>Plan</h2>${agent.todos ? `<ul class="todos">${agent.todos.map((t) => `<li class="${t.status}"><i>${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '▸' : '○'}</i><span>${esc(t.text)}</span></li>`).join('')}</ul>` : '<p class="hint">The developer writes its plan first.</p>'}</section>
          ${at?.report ? reportView(at, sel) : ''}
          ${setup && sel === 1 ? `<section class="panel"><h2>Workspace</h2>${checkList(setup)}</section>` : ''}
        </div></div>`
    },

    qa(vm) {
      const tried = Object.keys(vm.attempts).map(Number).filter((k) => vm.attempts[k].scope || vm.checks[`qa:${k}`] || vm.agents[`qa-${k}`])
      const sel = S.attemptView.qa ?? (tried.at(-1) || 1)
      const at = vm.attempts[sel]
      const checks = vm.checks[`qa:${sel}`]
      const agent = vm.agents[`qa-${sel}`]
      let html = tried.length > 1 ? `<div class="tabs">${tried.map((k) => `<button class="${k === sel ? 'on' : ''}" data-view="qa:${k}" type="button">Attempt ${k}${vm.attempts[k]?.qa && !vm.attempts[k].qa.approved ? ' <span class="bad">✕</span>' : ''}</button>`).join('')}</div>` : ''
      if (!at && !checks) return `${html}<section class="panel"><h2>QA</h2><p class="lead">QA starts when the developer finishes: first the machines (scope, secrets, lint, types, build, unit and end-to-end tests), then an AI QA engineer checks every acceptance criterion.</p></section>`
      html += `<section class="panel"><h2>Machine checks</h2><p class="lead">The same checks the deploy workflow runs, plus the backend's end-to-end tests, for the apps this change touches.</p>`
      if (at?.scope?.length) html += `<ul class="checks">${at.scope.map((p) => `<li class="bad"><i>✕</i><div class="nm">${esc(p)}</div><span></span></li>`).join('')}</ul>`
      else if (at?.scope) html += `<ul class="checks"><li class="ok"><i>✓</i><div class="nm">Scope and secrets: only allowed files changed, no secrets in the diff</div><span></span></li></ul>`
      html += checks ? checkList(checks) : ''
      html += '</section>'
      if (agent) {
        const v = at?.qa?.verdict ?? (agent.done ? null : partialJson(agent.json))
        html += `<section class="panel"><h2>AI QA review</h2><p class="lead">Claude reads the diff and checks each acceptance criterion against the code, plus permissions, conventions, edge cases and security.</p>${agentBlock(agent, { short: true })}${v ? verdictView(v, !agent.done) : ''}</section>`
      }
      if (at?.rework) html += reworkBox(at.rework)
      return html
    },

    deploy(vm) {
      const r = vm.req
      const release = S.state?.product.releaseBranch ?? 'the release branch'
      const lead = r.status === 'ready_to_deploy' ? 'QA passed. Deploy mode is "on a click": press Deploy to production above.' : r.mode === 'practice' ? 'Practice: the same steps, but nothing is pushed and the pipeline is simulated.' : `Production deploys from ${release}: the factory pushes one commit there and the repository's GitHub Actions workflow deploys it (API first, then the frontend).`
      const deploySteps = [['sync', `Up to date with ${release}`], ['commit', 'One commit for this requirement'], ['push', `Push to ${release}`], ['pipeline', 'GitHub Actions builds, tests and deploys'], ['health', 'Production answers']]
      const rollbackSteps = [['revert', 'Revert the change, then run the checks'], ['push', `Push to ${release}`], ['pipeline', 'GitHub Actions deploys'], ['health', 'Production answers']]
      return `<section class="panel"><h2>Deploy</h2><p class="lead">${esc(lead)}</p>${timelineView(vm.deploy, deploySteps, vm.checks.deploy)}</section>
        ${vm.rollback ? `<section class="panel"><h2>Roll back</h2><p class="lead">A revert commit through the same checks and pipeline.</p>${timelineView(vm.rollback, rollbackSteps, vm.checks.rollback)}</section>` : ''}`
    },
  }

  function timelineView(d, steps, checks) {
    const icon = { done: '✓', running: '•', failed: '✕', skipped: '–' }
    return `<ol class="timeline">${steps
      .map(([k, label], i) => {
        const s = d.steps[k]
        let extra = ''
        if (k === 'pipeline' && d.run) {
          extra = `<div class="jobs">${d.run.jobs.map((j) => `<div class="job ${j.conclusion ?? j.status}"><b>${esc(j.name)}</b><small>${esc(j.conclusion ?? String(j.status).replace('_', ' '))}${j.seconds ? ` · ${j.seconds}s` : ''}</small></div>`).join('')}</div>${d.run.url ? `<a href="${esc(d.run.url)}" target="_blank" rel="noopener">Open the run on GitHub ↗</a>` : ''}`
        }
        if (k === 'health' && d.health.length) extra = `<div class="jobs">${d.health.map((h) => `<div class="job ${h.ok ? 'success' : 'failure'}"><b>${esc(h.name)}</b><small>${h.code || 'no answer'} · ${h.ms} ms</small></div>`).join('')}</div>`
        if ((k === 'sync' || k === 'revert') && checks) extra = checkList(checks)
        return `<li class="${s?.status ?? ''}"><i>${s ? icon[s.status] : i + 1}</i><div><b>${label}</b><small>${esc(s?.detail ?? '')}</small>${extra}</div></li>`
      })
      .join('')}</ol>`
  }

  function welcome() {
    const first = !S.reqs.size
    return `<div class="welcome"><h1>${first ? 'Describe a change. Approve it. Watch it ship.' : 'Pick a requirement'}</h1>
      <p>You write what Resource Planner needs. The factory reads the code and writes a spec for you to approve. After you approve, it builds, tests and deploys the change on its own, and you can watch every step here.</p>
      <div class="how">
        <div><div class="who you">You</div><b>Requirement</b><small>What you need and why, in plain words.</small></div>
        <div><div class="who ai">AI analyst</div><b>Spec</b><small>Reads the code; writes stories, acceptance criteria, the files to change, risks and questions.</small></div>
        <div><div class="who you">You</div><b>Approve</b><small>Or reply with changes. Nothing is built before this.</small></div>
        <div><div class="who ai">AI developer</div><b>Build</b><small>Edits code on its own branch, writes tests, runs the checks.</small></div>
        <div><div class="who ai">Tests + AI QA</div><b>QA</b><small>Lint, types, builds, unit and e2e tests, then every criterion is reviewed. Fails go back to the developer.</small></div>
        <div><div class="who">GitHub Actions</div><b>Deploy</b><small>One commit to the release branch; the existing workflow deploys it, then production is checked.</small></div>
      </div>
      <p><button class="btn primary" data-new type="button">+ New requirement</button> ${first ? '<span class="hint">Tip: start with a <b>Practice</b> requirement to see the whole line for free.</span>' : ''}</p></div>`
  }

  // ---------------------------------------------------------------- pieces
  function specView(s, live = false) {
    const list = (items, cls = 'plain') => (items?.length ? `<ul class="${cls}">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '')
    const decision = { ready: ['Ready to build', 'good'], needs_clarification: ['Has questions for you', 'you'], not_feasible: ['Not feasible as asked', 'bad'] }[s.decision]
    return `${decision ? `<div class="facts"><span class="pill ${decision[1]}">${decision[0]}</span>${s.size ? `<span class="tag">size ${esc(s.size)}</span>` : ''}${(s.deploys ?? []).map((d) => `<span class="tag ${d}">deploys ${d}</span>`).join('')}</div>` : ''}
      ${s.title ? `<h3 style="font-size:19px;margin:8px 0 4px">${esc(s.title)}</h3>` : ''}
      ${s.summary ? `<p class="prose">${esc(s.summary)}</p>` : ''}
      ${s.questions?.length ? `<div class="sec"><h4>Questions for you</h4><ul class="qs">${s.questions.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></div>` : ''}
      ${s.userStories?.length ? `<div class="sec"><h4>User stories</h4>${list(s.userStories)}</div>` : ''}
      ${s.acceptanceCriteria?.length ? `<div class="sec"><h4>Acceptance criteria</h4><ul class="ac">${s.acceptanceCriteria.filter((a) => a?.id).map((a) => `<li><b>${esc(a.id)}</b><span>${esc(a.text)}</span><span></span></li>`).join('')}</ul></div>` : ''}
      <div class="split">
        ${s.changes?.length ? `<div class="sec"><h4>What changes in the code</h4><table class="files">${s.changes.filter((c) => c?.file).map((c) => `<tr><td>${esc(c.file)}</td><td><span class="tag ${esc(c.area)}">${esc(c.area)}</span>${esc(c.change)}</td></tr>`).join('')}</table></div>` : ''}
        <div>
          ${s.plan?.length ? `<div class="sec"><h4>Plan</h4><ol class="plain">${s.plan.map((p) => `<li>${esc(p)}</li>`).join('')}</ol></div>` : ''}
          ${s.testPlan?.length ? `<div class="sec"><h4>Tests</h4>${list(s.testPlan)}</div>` : ''}
        </div>
      </div>
      ${s.risks?.length ? `<div class="sec"><h4>Risks</h4>${s.risks.filter((x) => x?.risk).map((x) => `<div class="risk"><span>${esc(x.risk)}</span><small>${esc(x.mitigation)}</small></div>`).join('')}</div>` : ''}
      ${s.newDependencies?.length ? `<div class="sec"><h4>New dependencies (installed only if you approve)</h4><ul class="plain">${s.newDependencies.map((d) => `<li><code>${esc(d.name)}</code> in ${esc(d.dir)}: ${esc(d.reason)}</li>`).join('')}</ul></div>` : ''}
      ${s.outOfScope?.length ? `<div class="sec"><h4>Out of scope</h4>${list(s.outOfScope)}</div>` : ''}
      ${live ? '<p class="hint"><span class="caret"></span> writing…</p>' : ''}`
  }

  function agentBlock(a, { short = false } = {}) {
    const id = S.vm.req.id
    const file = (name) => `/api/requirements/${id}/${encodeURIComponent(name)}`
    const phase = a.done ? (a.ok ? `Finished in ${clock(a.seconds * 1000)}` : 'Stopped') : { reading: 'Reading the brief…', thinking: 'Thinking…', working: 'Working…', writing: 'Writing…', answering: 'Writing its answer…' }[a.phase] ?? 'Working…'
    const items = a.items.slice(-200)
    const hidden = a.items.length - items.length
    const steps = items
      .map((it) => {
        if (it.kind === 'text') return `<li class="say">${esc(it.text.trim())}</li>`
        const state = !it.result ? (a.done ? 'ok' : 'pending') : it.result.ok ? 'ok' : 'err'
        const icon = { pending: '•', ok: '✓', err: '✕' }[state]
        let more = ''
        if (it.name === 'Edit' && (it.old || it.new)) more = `<div class="mdiff">${(it.old ?? '').split('\n').slice(0, 40).map((l) => `<div class="del">- ${esc(l)}</div>`).join('')}${(it.new ?? '').split('\n').slice(0, 60).map((l) => `<div class="add">+ ${esc(l)}</div>`).join('')}</div>`
        else if (it.name === 'Write' && it.content) more = `<details data-k="w-${it.toolId}"><summary>new file</summary><pre>${esc(it.content)}</pre></details>`
        if (it.result?.output && it.name !== 'Edit' && it.name !== 'Write') more += `<details data-k="r-${it.toolId}" ${it.name === 'Bash' && state === 'err' ? 'open' : ''}><summary>${it.name === 'Bash' ? 'output' : 'result'}</summary><pre>${esc(it.result.output)}</pre></details>`
        return `<li class="tool ${state} ${it.name === 'Edit' || it.name === 'Write' ? 'edit' : ''}"><i>${icon}</i><div><div class="what">${esc(it.summary)}${it.why ? ` <span style="color:var(--dim)"># ${esc(it.why)}</span>` : ''}</div>${more}</div></li>`
      })
      .join('')
    const tail = !a.done && (!a.items.length || a.items.at(-1).kind !== 'text' || a.phase === 'thinking') ? `<li class="thinking">${a.phase === 'answering' ? 'Writing the structured answer' : 'Thinking'}<span class="caret"></span></li>` : ''
    return `<div class="agent ${a.done ? (a.ok ? 'done' : 'failed') : ''}">
      <div class="ahead"><span class="orb"></span><b>${phase}</b><span class="meta">${esc(String(a.model).replace(/^claude-/, ''))} · effort ${esc(a.effort)}${a.resumed ? ' · continuing its session' : ''}</span>
        <span class="clock" ${a.done ? '' : `data-since="${a.start}"`}>${a.done ? money(a.costUsd) : clock(Date.now() - a.start)}</span>
        <a href="${file(`${a.label}.prompt.md`)}" target="_blank" rel="noopener">brief</a>${a.done ? `<a href="${file(`${a.label}.output.json`)}" target="_blank" rel="noopener">answer</a>` : ''}</div>
      <ol class="steps ${short ? 'short' : ''}" data-scroll="agent-${a.label}">${hidden ? `<li class="thinking">${hidden} earlier steps not shown</li>` : ''}${steps}${tail}</ol>
    </div>`
  }

  function checkList(list) {
    return `<ul class="checks">${list
      .map((c) => {
        const icon = c.state === 'run' ? '<span class="spin"></span>' : { ok: '✓', bad: '✕', skip: '–' }[c.state]
        const detail = c.state === 'run' ? c.line : c.summary
        return `<li class="${c.state}"><i>${icon}</i><div><span class="nm">${esc(c.name)}</span>${detail ? `<small>${esc(detail)}</small>` : ''}</div><span class="sec2" ${c.state === 'run' ? `data-since="${c.start}"` : ''}>${c.state === 'run' ? clock(Date.now() - c.start) : c.seconds != null ? `${c.seconds}s` : ''}</span>${c.state === 'bad' && c.tail ? `<pre>${esc(c.tail)}</pre>` : ''}</li>`
      })
      .join('')}</ul>`
  }

  function reportView(at, n) {
    const r = at.report
    const files = at.files ?? []
    const key = `${S.vm.req.id}:${n}`
    const d = S.diffs[key]
    return `<section class="panel"><h2>What was built</h2><p class="prose">${esc(r.summary)}</p>
      ${files.length ? `<div class="sec"><h4>Files changed (${files.length})</h4><table class="files">${files.map((f) => `<tr><td>${esc(f.file)}</td><td><span style="color:var(--green)">+${f.added}</span> <span style="color:var(--orange)">−${f.deleted}</span>${(r.filesChanged.find((x) => x.file === f.file)?.why ? ` · ${esc(r.filesChanged.find((x) => x.file === f.file).why)}` : '')}</td></tr>`).join('')}</table></div>` : ''}
      ${r.testsAdded.length ? `<div class="sec"><h4>Tests added</h4><ul class="plain">${r.testsAdded.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
      ${r.deviations.length ? `<div class="sec"><h4>Different from the spec</h4><ul class="plain">${r.deviations.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
      <div class="sec">${d ? diffView(d) : `<button class="btn small" data-diff="${n}" type="button">Show the full diff</button>`}</div>
    </section>`
  }

  function diffView(text) {
    const files = text.split(/^diff --git /m).filter(Boolean)
    return `<div class="diff">${files
      .map((f, i) => {
        const name = (f.match(/^a\/(\S+)/) ?? [])[1] ?? 'file'
        const lines = f.split('\n').filter((l) => !/^(a\/|index |--- |\+\+\+ |new file|deleted file|similarity|rename)/.test(l))
        const add = lines.filter((l) => l.startsWith('+')).length
        const del = lines.filter((l) => l.startsWith('-')).length
        return `<details data-k="diff-${i}" ${files.length <= 3 ? 'open' : ''}><summary><span>${esc(name)}</span><em><span class="a">+${add}</span> <span class="d">−${del}</span></em></summary><div class="code">${lines.map((l) => `<div class="${l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}">${esc(l) || ' '}</div>`).join('')}</div></details>`
      })
      .join('')}</div>`
  }

  function verdictView(v, live) {
    const spec = S.vm.revisions[S.vm.req.revision]?.spec
    const min = 7
    const good = v.verdict === 'pass' && !(v.blockers ?? []).length && (v.score ?? 0) >= min
    const crit = (spec?.acceptanceCriteria ?? []).map((ac) => {
      const c = (v.criteria ?? []).find((x) => x?.id === ac.id)
      return `<li><b>${esc(ac.id)}</b><span>${esc(ac.text)}${c?.evidence ? `<small>${esc(c.evidence)}</small>` : ''}</span><span class="verdict ${c ? (c.met ? 'met' : 'unmet') : ''}">${c ? (c.met ? '✓ met' : '✕ not met') : live ? '…' : ''}</span></li>`
    })
    return `<div class="score"><div class="ring ${v.score == null ? '' : good ? 'good' : 'bad'}"><div><b>${v.score ?? '…'}</b><small>of 10</small></div></div><div>${v.verdict ? `<span class="pill ${good ? 'good' : 'bad'}">${good ? 'Passed' : 'Sent back'}</span>` : ''}<p class="prose" style="margin-top:6px">${esc(v.summary ?? '')}</p></div></div>
      ${crit.length ? `<div class="sec"><h4>Acceptance criteria</h4><ul class="ac">${crit.join('')}</ul></div>` : ''}
      ${(v.blockers ?? []).filter((b) => b?.problem).length ? `<div class="sec"><h4>Must fix</h4><ul class="blockers">${v.blockers.filter((b) => b?.problem).map((b) => `<li><b>${esc(b.problem)}</b>${b.file ? ` <code>${esc(b.file)}</code>` : ''}${b.fix ? `<p>${esc(b.fix)}</p>` : ''}</li>`).join('')}</ul></div>` : ''}
      ${(v.notes ?? []).length ? `<div class="sec"><h4>Notes</h4><ul class="plain">${v.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}
      ${v.releaseNotes ? `<div class="sec"><h4>Release notes</h4><p class="prose">${esc(v.releaseNotes)}</p></div>` : ''}`
  }

  function reworkBox(rw, incoming = false) {
    return `<section class="rework"><h3>${rw.last ? 'Out of rework attempts' : incoming ? `What QA sent back from attempt ${rw.attempt}` : `Sent back to the developer`}</h3><ul>${rw.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul></section>`
  }

  // ---------------------------------------------------------------- feed
  function feedLi(f) {
    return `<li class="${f.cls}"><time>${timeOf(f.t)}</time><i>${esc(f.icon)}</i><span>${esc(f.text)}</span></li>`
  }
  function renderFeed() {
    $('#feed').innerHTML = S.vm ? S.vm.feed.slice(-400).map(feedLi).join('') : ''
    if ($('#followFeed').checked) $('.feed').scrollTop = $('.feed').scrollHeight
  }

  // ---------------------------------------------------------------- top bar
  function renderTop() {
    const st = S.state
    if (!st) return
    $('#productName').textContent = `${st.product.name} · ${st.product.releaseBranch}`
    $('#deployMode').value = st.settings.deployMode
    const d = st.doctor
    const chip = (id, label) => {
      const c = d?.checks.find((x) => x.id === id)
      return `<button class="chip ${c ? c.level : ''}" data-setup type="button" title="${esc(c ? `${c.label}: ${c.detail}` : 'Not checked')}"><i></i>${esc(label)}</button>`
    }
    $('#envChips').innerHTML = chip('repo', st.settings.repoPath ? st.settings.repoPath.split('/').pop() : 'Repository') + chip('claude', 'Claude Code') + chip('gh', 'GitHub')
    const p = S.prod
    $('#prodChip').innerHTML = p
      ? `<a class="chip ${p.api.ok ? 'ok' : 'fail'}" href="${esc(p.urls.api + p.urls.apiHealth)}" target="_blank" rel="noopener"><i></i>API ${p.api.code || 'down'}</a><a class="chip ${p.frontend.ok ? 'ok' : 'fail'}" href="${esc(p.urls.frontend)}" target="_blank" rel="noopener"><i></i>App ${p.frontend.code || 'down'}</a>`
      : ''
  }

  // ---------------------------------------------------------------- scheduling
  let pending = 0
  let lastRender = 0
  function schedule() {
    if (pending) return
    const wait = Math.max(0, 140 - (Date.now() - lastRender))
    pending = setTimeout(() => {
      pending = 0
      lastRender = Date.now()
      renderDetail()
    }, wait)
  }

  setInterval(() => {
    for (const el of $$('[data-since]')) el.textContent = clock(Date.now() - Number(el.dataset.since))
  }, 500)

  // ---------------------------------------------------------------- data flow
  async function select(id, { keepPanel = false } = {}) {
    S.selected = id
    if (!keepPanel) {
      S.panel = null
      S.attemptView = {}
      S.showChanges = false
      S.draft = ''
    }
    history.replaceState(null, '', id ? `#${id}` : '#')
    renderBoard()
    if (!id) {
      S.vm = null
      renderDetail()
      renderFeed()
      return
    }
    const { req, events } = await api(`/api/requirements/${id}`)
    if (S.selected !== id) return
    const vm = newVm(req)
    for (const e of events) apply(vm, e)
    vm.req = req
    S.vm = vm
    renderDetail()
    renderFeed()
    $('#detail').scrollTop = 0
  }

  function connect() {
    const es = new EventSource('/api/stream')
    es.onmessage = (m) => {
      const e = JSON.parse(m.data)
      if (e.type === 'line') {
        S.lanes = e.lanes
        renderLanes()
        if (S.vm) schedule()
        return
      }
      if (e.req) {
        S.reqs.set(e.req.id, e.req)
        renderBoard()
      }
      if (S.vm && e.id === S.vm.req.id) {
        const f = apply(S.vm, e)
        if (f) {
          $('#feed').insertAdjacentHTML('beforeend', feedLi(f))
          if ($('#followFeed').checked) $('.feed').scrollTop = $('.feed').scrollHeight
        }
        if (e.type === 'req:updated' && !S.panel) S.attemptView = {}
        schedule()
      }
    }
    es.onerror = () => {
      // EventSource reconnects by itself; reload the selected requirement when it does.
      es.onopen = () => S.selected && select(S.selected, { keepPanel: true })
    }
  }

  async function refreshState() {
    S.state = await api('/api/state')
    S.lanes = S.state.lanes
    renderTop()
    renderLanes()
    if (!S.state.configured) openSetup()
  }

  async function refreshProd() {
    try {
      S.prod = await api('/api/production')
    } catch {
      S.prod = null
    }
    renderTop()
  }

  // ---------------------------------------------------------------- actions
  const ACTIONS = {
    approve: { confirm: null },
    reject: { confirm: ['Reject this requirement?', 'It is closed without building anything.', 'Reject'] },
    cancel: { confirm: ['Cancel the work in progress?', 'Claude and the checks stop now. Nothing reaches production; you can start again later.', 'Cancel it'] },
    deploy: { confirm: ['Deploy to production?', 'The factory pushes one commit to the release branch and GitHub Actions deploys it to the live app.', 'Deploy'] },
    retry: { confirm: null },
    redeploy: { confirm: ['Run the deploy again?', 'GitHub Actions deploys what is on the release branch now, including this change. Nothing new is pushed.', 'Redeploy'] },
    rollback: { confirm: ['Roll back this change?', 'The factory reverts its commit, runs the checks and pushes the revert, which deploys the previous behaviour to production.', 'Roll back'] },
  }

  async function act(action) {
    const id = S.selected
    const spec = ACTIONS[action]
    let comment = ''
    if (action === 'changes') {
      comment = $('#changesText')?.value ?? ''
      if (!comment.trim()) return $('#changesText')?.focus()
    } else if (spec?.confirm && !(await confirmBox(...spec.confirm))) return
    try {
      await api(`/api/requirements/${id}/${action}`, { comment })
      S.showChanges = false
      S.draft = ''
      S.panel = null
      S.attemptView = {}
    } catch (e) {
      await confirmBox('That did not work', e.message, 'OK', true)
    }
    schedule()
  }

  function confirmBox(title, text, go, alertOnly = false) {
    return new Promise((done) => {
      const box = $('#confirm')
      $('#confirmTitle').textContent = title
      $('#confirmText').textContent = text
      $('#confirmGo').textContent = go
      $('[data-close]', box).hidden = alertOnly
      box.hidden = false
      $('#confirmGo').focus()
      const finish = (v) => {
        box.hidden = true
        $('#confirmGo').onclick = null
        $('[data-close]', box).onclick = null
        done(v)
      }
      $('#confirmGo').onclick = () => finish(true)
      $('[data-close]', box).onclick = () => finish(false)
    })
  }

  // ---------------------------------------------------------------- setup
  function openSetup() {
    $('#setup').hidden = false
    $('#repoPath').value = S.state?.settings.repoPath ?? ''
    if (S.state?.doctor) renderDoctor(S.state.doctor)
  }
  function renderDoctor(d) {
    $('#doctor').innerHTML = d.checks.map((c) => `<li class="${c.level}"><i>${c.level === 'ok' ? '✓' : c.level === 'warn' ? '!' : '✕'}</i><div>${esc(c.label)}<small>${esc(c.detail)}</small>${c.level !== 'ok' && c.fix ? `<small class="fix">${esc(c.fix)}</small>` : ''}</div></li>`).join('')
    $('#saveRepo').disabled = !d.ready
    $('#setupHint').textContent = d.ready ? (d.checks.some((c) => c.level === 'warn') ? 'Ready, with warnings.' : 'Everything is ready.') : 'Fix the red items, then check again.'
  }
  $('#checkRepo').onclick = async () => {
    $('#setupHint').textContent = 'Checking…'
    renderDoctor(await api('/api/doctor', { repoPath: $('#repoPath').value }))
  }
  $('#repoPath').onkeydown = (e) => e.key === 'Enter' && $('#checkRepo').click()
  $('#saveRepo').onclick = async () => {
    try {
      await api('/api/setup', { repoPath: $('#repoPath').value })
      $('#setup').hidden = true
      await refreshState()
    } catch (e) {
      if (e.data?.doctor) renderDoctor(e.data.doctor)
      $('#setupHint').textContent = e.message
    }
  }

  // ---------------------------------------------------------------- composer
  function openComposer() {
    if (!S.state?.configured) return openSetup()
    $('#composer').hidden = false
    $('#composeErr').textContent = ''
    $('#reqTitle').focus()
  }
  $('#composeForm').onsubmit = async (e) => {
    e.preventDefault()
    try {
      const r = await api('/api/requirements', { title: $('#reqTitle').value, description: $('#reqText').value, mode: $('input[name=mode]:checked').value })
      $('#composer').hidden = true
      $('#reqTitle').value = ''
      $('#reqText').value = ''
      S.reqs.set(r.id, r)
      select(r.id)
    } catch (err) {
      $('#composeErr').textContent = err.message
    }
  }
  $('[data-close]', $('#composer')).onclick = () => ($('#composer').hidden = true)
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') for (const id of ['composer']) $(`#${id}`).hidden = true
  })

  // ---------------------------------------------------------------- clicks
  document.addEventListener('click', async (e) => {
    const t = e.target.closest('button, a')
    if (!t) return
    if (t.dataset.open) return select(t.dataset.open)
    if (t.dataset.panel !== undefined) {
      S.panel = t.dataset.panel || null
      S.attemptView = {}
      return renderDetail()
    }
    if (t.dataset.view) {
      const [k, v] = t.dataset.view.split(':')
      S.attemptView[k] = v === '' ? null : Number(v)
      if (v === '') delete S.attemptView[k]
      return renderDetail()
    }
    if (t.dataset.act) return act(t.dataset.act)
    if (t.hasAttribute('data-toggle-changes')) {
      S.showChanges = !S.showChanges
      renderDetail()
      return $('#changesText')?.focus()
    }
    if (t.dataset.diff) {
      const n = t.dataset.diff
      const text = await (await fetch(`/api/requirements/${S.selected}/diff-${n}.patch`)).text()
      S.diffs[`${S.selected}:${n}`] = text
      return renderDetail()
    }
    if (t.hasAttribute('data-new') || t.id === 'newReq') return openComposer()
    if (t.hasAttribute('data-setup')) return openSetup()
  })
  $('#deployMode').onchange = async (e) => {
    await api('/api/settings', { deployMode: e.target.value })
    await refreshState()
  }
  $('#followFeed').onchange = () => renderFeed()
  addEventListener('hashchange', () => {
    const id = location.hash.slice(1)
    if (id !== (S.selected ?? '') && (!id || S.reqs.has(id))) select(id || null)
  })
  addEventListener('focus', () => refreshState().catch(() => {}))

  // ---------------------------------------------------------------- start
  ;(async () => {
    await refreshState()
    for (const r of await api('/api/requirements')) S.reqs.set(r.id, r)
    renderBoard()
    connect()
    const fromHash = location.hash.slice(1)
    await select(S.reqs.has(fromHash) ? fromHash : null)
    refreshProd()
    setInterval(refreshProd, 60_000)
  })()
}
