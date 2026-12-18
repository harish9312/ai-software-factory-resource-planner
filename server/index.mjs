// The factory's server: serves the UI, runs the line, and streams every event to the browser
// (Server-Sent Events). It runs on the PM's machine, because the line needs that machine's
// repository folder, Claude Code login and git credentials. No dependencies: `npm start`.
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, resolve } from 'node:path'
import { loadConfig, ROOT, saveLocal } from '../src/config.mjs'
import { doctor } from '../src/doctor.mjs'
import * as line from '../src/line.mjs'
import * as store from '../src/store.mjs'

const config = loadConfig()
const PORT = Number(process.env.PORT ?? config.server.port)
const clients = new Set()
let lastDoctor = null

const send = (res, event) => res.write(`data: ${JSON.stringify(event)}\n\n`)
const broadcast = (event) => clients.forEach((res) => send(res, event))
store.subscribe(broadcast)
line.onChange((lanes) => broadcast({ type: 'line', lanes }))

// ------------------------------------------------------------------ helpers

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}
const body = (req) =>
  new Promise((done) => {
    let s = ''
    req.on('data', (d) => (s += d))
    req.on('end', () => {
      try {
        done(JSON.parse(s || '{}'))
      } catch {
        done({})
      }
    })
  })

const LOCAL = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`])
/** Only this page may drive the factory: no other website (CSRF), no other host name (DNS rebinding). */
const trusted = (req) => {
  if (!LOCAL.has(req.headers.host)) return false
  if (req.method !== 'POST') return true
  const origin = req.headers.origin
  return (!origin || LOCAL.has(origin.replace(/^http:\/\//, ''))) && /^application\/json\b/.test(req.headers['content-type'] ?? '')
}

let health = { at: 0, value: null }
async function production() {
  if (Date.now() - health.at < 60_000) return health.value
  const c = loadConfig().product.production
  const probe = async (url) => {
    const started = Date.now()
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(8000) })
      return { ok: r.status === 200, code: r.status, ms: Date.now() - started }
    } catch {
      return { ok: false, code: 0, ms: Date.now() - started }
    }
  }
  const [api, frontend] = await Promise.all([probe(`${c.api}${c.apiHealth}`), probe(c.frontend)])
  health = { at: Date.now(), value: { api, frontend, urls: c } }
  return health.value
}

// ------------------------------------------------------------------ routes

const STATIC = { '/': 'index.html', '/app.js': 'app.js', '/styles.css': 'styles.css' }
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }

const routes = {
  'GET /api/state': (req, res) => {
    const c = loadConfig()
    json(res, 200, {
      configured: Boolean(c.repoPath) && Boolean(lastDoctor?.ready),
      product: c.product,
      settings: { repoPath: c.repoPath, deployMode: c.deployMode, model: c.ai.model, maxReworkLoops: c.line.maxReworkLoops, budgetUsd: c.ai.budgetUsd },
      doctor: lastDoctor,
      lanes: line.state(),
    })
  },

  'POST /api/doctor': async (req, res) => {
    const { repoPath } = await body(req)
    const result = doctor(loadConfig(), repoPath || undefined)
    if (!repoPath || result.repoPath === loadConfig().repoPath) lastDoctor = result
    json(res, 200, result)
  },

  'POST /api/setup': async (req, res) => {
    const { repoPath } = await body(req)
    const result = doctor(loadConfig(), repoPath)
    if (!result.ready) return json(res, 422, { error: 'Fix the failing checks first.', doctor: result })
    saveLocal({ repoPath: result.repoPath })
    lastDoctor = result
    json(res, 200, { ok: true, doctor: result })
  },

  'POST /api/settings': async (req, res) => {
    const { deployMode } = await body(req)
    if (!['auto', 'hold'].includes(deployMode)) return json(res, 400, { error: 'deployMode is auto or hold.' })
    saveLocal({ deployMode })
    json(res, 200, { ok: true })
  },

  'GET /api/production': async (req, res) => json(res, 200, await production()),

  'GET /api/requirements': (req, res) => json(res, 200, store.list().map(store.summary)),

  'POST /api/requirements': async (req, res) => {
    const { title, description, mode } = await body(req)
    if (!String(title ?? '').trim() || !String(description ?? '').trim()) return json(res, 400, { error: 'Give the requirement a title and a description.' })
    if (!loadConfig().repoPath) return json(res, 409, { error: 'Choose the repository folder first.' })
    const r = line.submit({ title: String(title).trim().slice(0, 140), description: String(description).trim().slice(0, 20_000), mode })
    json(res, 200, store.summary(r))
  },

  'GET /api/stream': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    send(res, { type: 'line', lanes: line.state() })
    clients.add(res)
    const ping = setInterval(() => res.write(': ping\n\n'), 15_000)
    req.on('close', () => {
      clearInterval(ping)
      clients.delete(res)
    })
  },
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  if (!trusted(req)) return json(res, 403, { error: 'Forbidden.' })
  try {
    if (req.method === 'GET' && STATIC[url.pathname]) {
      const file = STATIC[url.pathname]
      res.writeHead(200, { 'content-type': `${TYPES[extname(file)]}; charset=utf-8`, 'cache-control': 'no-store' })
      return res.end(readFileSync(resolve(ROOT, 'ui', file)))
    }
    const route = routes[`${req.method} ${url.pathname}`]
    if (route) return await route(req, res)

    const m = url.pathname.match(/^\/api\/requirements\/(REQ-\d+)(?:\/([\w.-]+))?$/)
    if (m) {
      const [, id, part] = m
      const r = store.get(id)
      if (!r) return json(res, 404, { error: 'No such requirement.' })
      if (req.method === 'GET' && !part) return json(res, 200, { req: store.summary(r), events: store.events(id) })
      if (req.method === 'GET' && part) {
        const text = store.read(id, part)
        if (text === null) return json(res, 404, { error: 'No such file.' })
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        return res.end(text)
      }
      if (req.method === 'POST' && part) {
        const { comment } = await body(req)
        try {
          line.act(id, part, comment)
          return json(res, 200, { ok: true, req: store.summary(store.get(id)) })
        } catch (e) {
          return json(res, 409, { error: e.message })
        }
      }
    }
    json(res, 404, { error: 'Not found.' })
  } catch (e) {
    json(res, 500, { error: e.message })
  }
})

lastDoctor = config.repoPath ? doctor(config) : null
line.boot()
server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`
  console.log(`Resource Planner factory: ${url}  (Ctrl-C to stop)`)
  if (lastDoctor && !lastDoctor.ready) console.log('Setup needs attention: open the page to see what is missing.')
  if (!process.argv.includes('--no-open') && process.platform === 'darwin') spawn('open', [url], { stdio: 'ignore' })
})

const shutdown = () => {
  console.log('\nStopping. Work in progress is stopped and can be retried from the page.')
  line.stopAll()
  setTimeout(() => process.exit(0), 1500)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
