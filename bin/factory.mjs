#!/usr/bin/env node
// `npm run doctor`: is this machine ready to run the line? (The real interface is `npm start`.)
import { loadConfig } from '../src/config.mjs'
import { doctor } from '../src/doctor.mjs'

const [command, arg] = process.argv.slice(2)
if (command === 'doctor') {
  const result = doctor(loadConfig(), arg)
  for (const c of result.checks) console.log(`${{ ok: '✓', warn: '!', fail: '✗' }[c.level]} ${c.label}: ${c.detail}${c.level !== 'ok' && c.fix ? `\n    → ${c.fix}` : ''}`)
  console.log(result.ready ? '\nReady. Start the factory with: npm start' : '\nNot ready yet: fix the ✗ items.')
  process.exitCode = result.ready ? 0 : 1
} else {
  console.log('Usage:\n  npm start                 the factory (opens http://localhost:4400)\n  npm run doctor [folder]   check this machine')
}
