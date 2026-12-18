// Where requirements live: data/requirements/REQ-001/
//   requirement.json   its current state
//   events.jsonl       everything that happened to it, one JSON line per event (the UI replays this)
//   *.prompt.md, *.output.json, spec-N.json, diff-N.patch …  the paper trail
// Every event also goes to live subscribers (the UI's event stream).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { DATA } from './config.mjs'

const DIR = resolve(DATA, 'requirements')
const listeners = new Set()
const counters = new Map() // events written per requirement, so every event gets a sequence number

export const subscribe = (fn) => {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export const dirOf = (id) => resolve(DIR, id)

export function list() {
  if (!existsSync(DIR)) return []
  return readdirSync(DIR)
    .filter((id) => existsSync(resolve(DIR, id, 'requirement.json')))
    .map(get)
    .sort((a, b) => b.number - a.number)
}

export function get(id) {
  const file = resolve(DIR, id, 'requirement.json')
  if (!/^REQ-\d+$/.test(id) || !existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8'))
}

export function create({ title, description, mode }) {
  mkdirSync(DIR, { recursive: true })
  const number = Math.max(0, ...list().map((r) => r.number)) + 1
  const id = `REQ-${String(number).padStart(3, '0')}`
  const now = new Date().toISOString()
  const req = {
    id,
    number,
    title,
    description,
    mode, // "real" | "practice"
    status: 'analyzing',
    stage: 'analysis',
    createdAt: now,
    updatedAt: now,
    costUsd: 0,
    revision: 0,
    attempt: 0,
    sessions: {},
    comments: [],
  }
  mkdirSync(dirOf(id), { recursive: true })
  write(req)
  emit(id, 'req:created', { req: summary(req) })
  return req
}

function write(req) {
  writeFileSync(resolve(dirOf(req.id), 'requirement.json'), `${JSON.stringify(req, null, 2)}\n`)
}

/** Changes a requirement and tells everyone. */
export function update(id, patch) {
  const req = { ...get(id), ...patch, updatedAt: new Date().toISOString() }
  write(req)
  emit(id, 'req:updated', { req: summary(req) })
  return req
}

export function addCost(id, usd) {
  if (!usd) return
  const req = get(id)
  update(id, { costUsd: Math.round((req.costUsd + usd) * 10000) / 10000 })
}

/** What the board needs to know, without the heavy fields. */
export function summary(req) {
  const { sessions, ...rest } = req
  return rest
}

export function emit(id, type, data = {}) {
  const file = resolve(dirOf(id), 'events.jsonl')
  if (!counters.has(id)) counters.set(id, existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0)
  const n = counters.get(id) + 1
  counters.set(id, n)
  const event = { n, t: Date.now(), id, type, ...data }
  appendFileSync(file, `${JSON.stringify(event)}\n`)
  for (const fn of listeners) fn(event)
  return event
}

export function events(id) {
  const file = resolve(dirOf(id), 'events.jsonl')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

export function save(id, name, data) {
  writeFileSync(resolve(dirOf(id), name), typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`)
}

export function read(id, name) {
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) return null
  const file = resolve(dirOf(id), name)
  return existsSync(file) ? readFileSync(file, 'utf8') : null
}

/** A one-line, human-readable entry in the requirement's activity log. */
export const log = (id, level, msg) => emit(id, 'log', { level, msg: String(msg) })
