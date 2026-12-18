// Station 3, QA: machines first (scope, secrets, then lint, types, build, unit and end-to-end
// tests for the apps that changed), then an AI QA engineer checks every acceptance criterion
// against the code. Anything that fails goes back to the developer with the exact reason.
import { fill, readPrompt, runAgent } from '../claude.mjs'
import { runChecks, scopeProblems } from '../checks.mjs'
import * as store from '../store.mjs'
import { changes, ensureInstalled } from '../workspace.mjs'

const str = { type: 'string' }
const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props })

export const QA_SCHEMA = obj({
  verdict: { type: 'string', enum: ['pass', 'fail'] },
  score: { type: 'integer', minimum: 1, maximum: 10 },
  summary: str,
  criteria: { type: 'array', items: obj({ id: str, met: { type: 'boolean' }, evidence: str }) },
  blockers: { type: 'array', items: obj({ problem: str, fix: str, file: str }) },
  notes: { type: 'array', items: str },
  releaseNotes: str,
})

const tailOf = (text, n = 40) => text.split('\n').slice(-n).join('\n')

export async function qa({ req, config, spec, ws, base, attempt, report, signal }) {
  const files = changes(ws, base)
  store.emit(req.id, 'qa:files', { attempt, files })

  const scope = scopeProblems(ws, base, files, { config, spec })
  store.emit(req.id, 'qa:scope', { attempt, problems: scope })
  if (scope.length) return { approved: false, problems: scope, files }

  await ensureInstalled(ws, config, { reqId: req.id, stage: 'qa', signal })
  const checks = await runChecks({ reqId: req.id, stage: 'qa', ws, config, files, signal })
  const failed = checks.filter((c) => !c.ok)
  if (failed.length) {
    return { approved: false, files, checks, problems: failed.map((c) => `\`${c.cmd}\` in ${c.dir === '.' ? 'the repo root' : c.dir}/ failed:\n${tailOf(c.tail)}`) }
  }

  const prompt = [
    '# APPROVED SPECIFICATION',
    JSON.stringify(spec, null, 2),
    '',
    "# THE DEVELOPER'S REPORT",
    JSON.stringify(report, null, 2),
    '',
    '# WHAT CHANGED',
    `Base commit: ${base}. See it with \`git diff ${base.slice(0, 12)} HEAD\`.`,
    ...files.map((f) => `- ${f.file} (+${f.added} −${f.deleted})`),
    '',
    '# MACHINE CHECKS (all passed)',
    ...checks.map((c) => `- ${c.name}`),
    '',
    'Review it.',
  ].join('\n')

  const { data: verdict } = await runAgent({
    reqId: req.id,
    stage: 'qa',
    label: `qa-${attempt}`,
    cwd: ws,
    system: fill(readPrompt('qa.md'), { product: config.product.name }),
    prompt,
    schema: QA_SCHEMA,
    tools: ['Read', 'Glob', 'Grep', 'Bash'],
    allow: ['Read', 'Glob', 'Grep', 'Bash(git diff *)', 'Bash(git diff)', 'Bash(git log *)', 'Bash(git show *)', 'Bash(git status)'],
    model: config.ai.model,
    effort: config.ai.effort.qa,
    budgetUsd: config.ai.budgetUsd.qa,
    signal,
    practice: req.mode === 'practice',
  })

  const unmet = verdict.criteria.filter((c) => !c.met)
  const missing = spec.acceptanceCriteria.filter((ac) => !verdict.criteria.some((c) => c.id === ac.id))
  const problems = [
    ...unmet.map((c) => `Acceptance criterion ${c.id} is not met: ${c.evidence}`),
    ...missing.map((ac) => `Acceptance criterion ${ac.id} was not checked: ${ac.text}`),
    ...verdict.blockers.map((b) => `${b.problem}${b.file ? ` (${b.file})` : ''} Fix: ${b.fix}`),
  ]
  if (verdict.verdict !== 'pass' && !problems.length) problems.push(`QA failed the change: ${verdict.summary}`)
  if (verdict.score < config.line.minQaScore && !problems.length) problems.push(`QA scored it ${verdict.score}/10 (needs ${config.line.minQaScore}): ${verdict.summary}`)
  return { approved: problems.length === 0, problems, verdict, checks, files }
}
