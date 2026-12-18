// Station 1, analysis: an AI analyst reads the codebase (read-only) and turns the PM's
// requirement into a specification the PM can approve: user stories, acceptance criteria,
// the files that change, a plan, a test plan, risks and open questions.
import { fill, readPrompt, runAgent } from '../claude.mjs'
import * as store from '../store.mjs'
import { pathOf, refresh } from '../workspace.mjs'

const str = { type: 'string' }
const strs = { type: 'array', items: str }
const obj = (props, required = Object.keys(props)) => ({ type: 'object', additionalProperties: false, required, properties: props })

export const SPEC_SCHEMA = obj({
  decision: { type: 'string', enum: ['ready', 'needs_clarification', 'not_feasible'] },
  title: str,
  summary: str,
  userStories: strs,
  acceptanceCriteria: { type: 'array', items: obj({ id: str, text: str }) },
  changes: { type: 'array', items: obj({ file: str, area: { type: 'string', enum: ['frontend', 'api', 'tests', 'docs'] }, change: str }) },
  plan: strs,
  testPlan: strs,
  risks: { type: 'array', items: obj({ risk: str, mitigation: str }) },
  outOfScope: strs,
  questions: strs,
  newDependencies: { type: 'array', items: obj({ name: str, dir: { type: 'string', enum: ['.', 'backend'] }, reason: str }) },
  size: { type: 'string', enum: ['S', 'M', 'L', 'XL'] },
  deploys: { type: 'array', items: { type: 'string', enum: ['api', 'frontend'] } },
})

export async function analyze({ req, config, signal }) {
  const revision = req.revision + 1
  const practice = req.mode === 'practice'
  const ws = pathOf('analysis')
  const base = await refresh('analysis', config, { reqId: req.id, signal })
  store.log(req.id, 'ok', `Reading ${config.product.releaseBranch} at ${base.slice(0, 7)}, the code production runs`)

  const previous = revision > 1 ? JSON.parse(store.read(req.id, `spec-${revision - 1}.json`) ?? 'null') : null
  const reply = req.comments.filter((c) => c.action === 'changes').at(-1)
  const prompt = previous && req.sessions.analyst
    ? [
        `The PM read your specification (version ${revision - 1}) and replied:`,
        '',
        reply?.text ?? '(no comment)',
        '',
        'Update the specification: answer their points, re-check the code where needed, and return the full specification again.',
      ].join('\n')
    : [
        '# REQUIREMENT (from the PM)',
        `Title: ${req.title}`,
        '',
        req.description,
        ...(previous ? ['', '# YOUR PREVIOUS SPECIFICATION', JSON.stringify(previous, null, 2), '', '# THE PM REPLIED', reply?.text ?? ''] : []),
        '',
        '# CONTEXT',
        `This checkout is the release branch \`${config.product.releaseBranch}\` at ${base.slice(0, 7)}: exactly what runs in production.`,
        'Deploys: changes under backend/ go to the API; everything else (except docs and Markdown) goes to the frontend.',
        '',
        'Write the specification.',
      ].join('\n')

  const { data, sessionId } = await runAgent({
    reqId: req.id,
    stage: 'analysis',
    label: `analyst-r${revision}`,
    cwd: ws,
    system: fill(readPrompt('analyst.md'), { product: config.product.name, release: config.product.releaseBranch }),
    prompt,
    schema: SPEC_SCHEMA,
    tools: ['Read', 'Glob', 'Grep'],
    allow: ['Read', 'Glob', 'Grep'],
    model: config.ai.model,
    effort: config.ai.effort.analyst,
    budgetUsd: config.ai.budgetUsd.analyst,
    resume: previous ? req.sessions.analyst : undefined,
    signal,
    practice,
  })
  store.save(req.id, `spec-${revision}.json`, data)
  return { spec: data, revision, sessionId, base }
}
