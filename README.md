# Resource Planner software factory

A project manager writes a requirement in a browser page. The factory turns it into a change in
production, and every step is visible along the way:

```
 PM writes a requirement
   → AI analyst reads the code, writes a spec (stories, acceptance criteria, files, risks, questions)
   → PM approves, asks for changes, or rejects               ← the only human gate
   → AI developer builds it on its own branch, adds tests, runs the checks
   → QA: scope and secret checks, lint, types, builds, unit and e2e tests, then an AI QA review
     of every acceptance criterion; failures go back to the developer (up to 2 times)
   → Deploy: one commit pushed to the release branch; the repo's own GitHub Actions workflow
     checks and deploys API and frontend to Vercel; the factory watches it and checks production
   → Live (with a one-click roll back)
```

The AI is Claude Code running on the PM's own machine with the PM's own login: `claude -p`
in headless mode, streaming every step to the page.

## Why it runs on the PM's machine and not on Vercel

A Vercel deployment can't do the three things this needs:

- **Reach the local repository folder.** A Vercel function runs in Vercel's cloud and has no
  access to files on the PM's computer.
- **Use the PM's Claude Code CLI and login.** That CLI is installed and signed in on the PM's
  machine. A Vercel function can't start a program on someone's laptop.
- **Run for 10–40 minutes.** A real requirement runs long: installs, builds, 122 backend tests,
  AI work, then the deploy pipeline. Vercel functions are stopped after a few minutes.

So the factory is a small Node server you run on the PM's machine, and its page opens at
http://localhost:4400. Nothing is installed; it has no dependencies.

## Set up on the PM's machine

You need:

- **Node.js 20 or newer.**
- **Claude Code**, installed and logged in. Check with `claude auth status`.
- **The GitHub CLI**, logged in as someone who can push to the Resource Planner repository. Check with `gh auth status`.
- **Git set up with the email of your GitHub account** (`git config --global user.email …`).
  The factory commits as you, and Vercel only deploys commits whose author is a GitHub user
  who can deploy the Vercel project.
- **A clone of the resource-planner repository** anywhere on disk.

```bash
git clone https://github.com/harish9312/ai-software-factory-resource-planner.git
cd ai-software-factory-resource-planner
cp factory.config.local.example.json factory.config.local.json   # then fill it in, below
npm run doctor -- ~/path/to/resource-planner   # optional: checks everything below
npm start                                       # opens http://localhost:4400
```

`factory.config.local.json` holds your deployment's own values, and git ignores it:

- **The release branch:** the branch whose pushes deploy production.
- **The production URLs** of the frontend and the API.

Its values override `factory.config.json`, which keeps only examples for them.

The first time, the page asks for the repository folder and checks the machine:

- **Settings:** the release branch and production URLs are filled in.
- **Node:** version 20 or newer.
- **The folder:** it's a Resource Planner clone with a GitHub origin.
- **The release branch:** it exists on GitHub.
- **The deploy workflow:** it deploys on push to that branch.
- **Claude Code:** installed and logged in.
- **Git identity:** commits will be authored by your GitHub account.
- **GitHub:** `gh` can push.

The folder is saved in `.factory/local.json`.

**Try it first:** create a **Practice** requirement. It runs the whole line (workspace, real lint
and build, the stage rail, the deploy timeline) with canned AI answers and a pretend deploy.
It costs nothing and never pushes.

## Using it

| You do | The factory does |
| --- | --- |
| **+ New requirement**: what you need and why, in plain words | The analyst reads the code (read-only) and writes a spec. 1–3 minutes, usually well under $1. |
| Read the spec: **Approve and build**, **Request changes** (with your notes or answers), or **Reject** | Changes go back to the analyst, which continues its session and writes spec v2. |
| Nothing, until it ships | It develops, runs QA and reworks what fails. Then it deploys and watches GitHub Actions and production. |
| **Roll back**, if needed | It reverts the commit, runs the checks, pushes the revert and watches the deploy. |

**Deploy** in the top bar has two settings:

- **automatically** (default): ships as soon as QA passes.
- **on a click**: stops at "Ready to deploy" until someone presses **Deploy to production**.

You can **cancel** a requirement at any time until its commit is pushed. **Retry** restarts a
failed one.

Everything runs one requirement at a time per lane. The analyst can write a spec for the next
requirement while the build line works on an approved one.

## Safety

- **Your folder is never touched.** The factory works in two clones of it, both under
  `data/workspaces/`:
  - `analysis`: the analyst only reads it.
  - `build`: the developer edits it.

  Both point at GitHub and start from the latest release branch.
- **The AI has narrow permissions:**
  - The analyst and QA can only read code (QA can also run `git diff`/`log`).
  - The developer can edit files and run the project's checks. It can't commit, push, install
    packages, call the network or use Vercel (`--permission-mode dontAsk` with explicit
    allow and deny lists).
  - Each run has a spending cap (`ai.budgetUsd`).
- **QA is machines first, then the AI.** The QA stage fails when any of these is true:
  - Nothing changed.
  - A protected path changed: `.github/`, `vendor/`, `.vercel/`, `.env*`.
  - A package file changed when the approved spec adds no dependency.
  - The diff contains something that looks like a secret.
  - Any check fails.

  Only then does the AI QA judge the acceptance criteria.
- **Only the factory pushes.** It pushes one squashed commit, to the release branch only. The
  commit is authored by the PM's git identity. Its message has the requirement, the release
  notes, the criteria and a line saying the factory built it; there's no AI attribution trailer.
  The repository's existing workflow does the deploy.
- **When a deploy fails after the push**, the requirement offers **Redeploy**. That runs the
  workflow's manual trigger for what's on the release branch; nothing new is pushed.
- **Rollback is a revert commit** through the same checks and pipeline.
- **All work runs locally.** The server listens on 127.0.0.1 and refuses cross-site requests.

## Where things are

```
server/index.mjs        HTTP API, live event stream (SSE), static page
ui/                     the page (index.html, app.js, styles.css; no build step)
src/line.mjs            the line: lanes, jobs, PM actions, recovery after a restart
src/stations/           analyze, develop, qa, deploy (+ rollback)
src/claude.mjs          runs `claude -p` and streams its steps as events; practice mode replays fixtures/
src/workspace.mjs       the two clones, installs, branches, diffs
src/checks.mjs          scope/secret checks and the project's checks
src/doctor.mjs          machine readiness
prompts/                analyst, developer and QA briefs
factory.config.json     product, checks, models, budgets, rework limit, minimum QA score
factory.config.local.json   your release branch and production URLs (git-ignored; see the .example)
data/requirements/REQ-n requirement.json, events.jsonl (everything shown), specs, reports, diffs, AI briefs/answers
```

### Settings

Settings are in `factory.config.json`, and `factory.config.local.json` overrides it key by key:

- **Production URLs** and the release branch (set them in the local file).
- **Check commands:** the same ones the deploy workflow runs, plus the backend's e2e tests.
- **Model and effort** per role, and **budget caps** per run.
- **`line.maxReworkLoops`** (default 2) and **`line.minQaScore`** (default 7).

### Tests

Run `npm test` to test the factory's own pieces.
