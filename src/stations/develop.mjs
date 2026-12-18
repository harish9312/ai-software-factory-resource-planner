// Station 2, development: an AI developer implements the approved spec in the build workspace,
// on the requirement's own branch. It can read and edit code and run the project's checks; it
// cannot commit, push, install packages, start servers or reach the network. The factory
// commits its work afterwards.
import { fill, readPrompt, runAgent } from '../claude.mjs'
import { commitAll } from '../workspace.mjs'

const str = { type: 'string' }
const obj = (props) => ({ type: 'object', additionalProperties: false, required: Object.keys(props), properties: props })

export const DEV_SCHEMA = obj({
  summary: str,
  filesChanged: { type: 'array', items: obj({ file: str, why: str }) },
  testsAdded: { type: 'array', items: str },
  checksRun: { type: 'array', items: obj({ command: str, passed: { type: 'boolean' } }) },
  deviations: { type: 'array', items: str },
  notes: { type: 'array', items: str },
})

// What the developer may run. Compound commands (`cd backend && npx jest`) are checked part by part.
const ALLOW = [
  'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite',
  'Bash(cd *)', 'Bash(ls *)', 'Bash(ls)', 'Bash(pwd)',
  'Bash(npm run lint)', 'Bash(npm run build)', 'Bash(npm run typecheck)', 'Bash(npm test)', 'Bash(npm test *)',
  'Bash(npm run test:e2e)', 'Bash(npm run test:e2e *)', 'Bash(npx jest)', 'Bash(npx jest *)', 'Bash(npx tsc *)', 'Bash(npx oxlint *)',
  'Bash(git status)', 'Bash(git status *)', 'Bash(git diff)', 'Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)',
  'Bash(head *)', 'Bash(tail *)', 'Bash(grep *)', 'Bash(wc *)', 'Bash(sort *)', 'Bash(cat *)',
]
const DENY = ['Bash(git push *)', 'Bash(git commit *)', 'Bash(git reset *)', 'Bash(git checkout *)', 'Bash(npm install *)', 'Bash(npm i *)', 'Bash(npx vercel *)', 'Bash(vercel *)', 'Bash(curl *)', 'Bash(rm -rf *)']

export async function develop({ req, config, spec, ws, attempt, feedback, signal }) {
  const rework = attempt > 1 && req.sessions.developer
  const prompt = rework
    ? [
        `QA sent your change back (attempt ${attempt - 1}). Fix exactly these problems, then re-run the relevant checks:`,
        '',
        ...feedback.map((p, i) => `${i + 1}. ${p}`),
        '',
        'Return the full report again, describing the change as a whole.',
      ].join('\n')
    : [
        '# APPROVED SPECIFICATION',
        JSON.stringify(spec, null, 2),
        '',
        '# THE PM\'S ORIGINAL REQUIREMENT',
        `Title: ${req.title}`,
        req.description,
        ...(feedback ? ['', '# PROBLEMS FROM THE LAST ATTEMPT (fix these too)', ...feedback.map((p, i) => `${i + 1}. ${p}`)] : []),
        '',
        'Implement it.',
      ].join('\n')

  const { data, sessionId } = await runAgent({
    reqId: req.id,
    stage: 'development',
    label: `developer-${attempt}`,
    cwd: ws,
    system: fill(readPrompt('developer.md'), { product: config.product.name }),
    prompt,
    schema: DEV_SCHEMA,
    tools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'TodoWrite'],
    allow: ALLOW,
    deny: DENY,
    model: config.ai.model,
    effort: config.ai.effort.developer,
    budgetUsd: config.ai.budgetUsd.developer,
    resume: rework ? req.sessions.developer : undefined,
    signal,
    practice: req.mode === 'practice',
  })
  const sha = commitAll(ws, `${req.id}: ${spec.title} (attempt ${attempt})`)
  return { report: data, sha, sessionId }
}
