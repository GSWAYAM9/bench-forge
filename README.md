# BenchForge — Track 1 Coding Task Factory

BenchForge turns a pinned TypeScript repository snapshot into a coding benchmark package. A package contains a feature request, behavioral requirements, reference implementation, feature tests, and behavioral mutants. The validator checks that the task is non-trivial, solvable, regression-safe, and that its tests catch the supplied faults.

## Quick start

Requirements: Node.js 20+ and npm.

```sh
npm install
cp .env.example .env
# Set GEMINI_API_KEY in .env to enable live task generation.
npm run dev
```

Open `http://localhost:3000`. Without a Gemini key, you can browse and validate the included sample packages, inspect the repository fixtures, and export sample JSON. Live generation requires a valid `GEMINI_API_KEY`.

For a production build:

```sh
npm run build
NODE_ENV=production npm start
```

## Demo flow

1. Open **Task Packages** and inspect a sample package and its five-gate evidence.
2. Open **Repositories** and run the pinned fixture's baseline regression suite.
3. Choose **Pipeline Generator**, select a fixture and variation axis, then generate a task.
4. Inspect validation results and export the package JSON.

The generator uses Gemini structured output, then validates generated artifacts locally. It makes at most one repair request when a generated package does not pass validation. No API key is needed for the deterministic sample/demo flow.

## What's included

- Three small, pinned TypeScript domain fixtures: shopping cart, priority queue, and rate limiter.
- Four curated sample tasks across four behavioral variation axes.
- Gemini-backed task synthesis with structured output and bounded repair.
- Five validation gates: baseline health, fail-to-pass, reference feature, reference regression, and mutant killing.
- Candidate code evaluator, variation analysis, package inspector, and JSON export.
- Reproducible evidence generator: `npm run evidence` writes validation reports and variation metrics to `evidence/`.

## Submission bundle

Upload through the Participant Dashboard:

- This runnable source repository.
- `evidence/sample-validation.json` and `evidence/variation-report.json`.
- Sample package exports in `evidence/sample-packages/`.
- `docs/TECHNICAL_EXPLANATION.md`.
- A short screen recording or live demo using the flow above.

See [the project plan](docs/PROJECT_PLAN.md), [architecture](docs/ARCHITECTURE.md), and [submission checklist](docs/SUBMISSION.md).

## Important scope note

The workspace did not include an organizer-provided repository or task-interface specification. The bundled repositories are intentionally small TypeScript fixtures used to demonstrate the full generation and validation loop. Before claiming compatibility with an organizer-supplied target, replace or adapt these fixtures to that repository and its interface. The repository and task interfaces are defined in `src/lib/types.ts` and `src/lib/repositories.ts`.

## Security and limitations

The in-memory Node VM runner is suitable for deterministic, pure TypeScript benchmark fixtures. Node's `vm` module is not a hardened security boundary for arbitrary hostile code. Do not expose this prototype as a public multi-tenant service that executes untrusted submissions; use an OS/container isolation boundary for that deployment. Current fixtures do not cover multi-process builds, native dependencies, databases, or networked services. Generated packages should receive human review for ambiguity and benchmark leakage before publication.

## Commands

```sh
npm run dev       # Express API + Vite development server
npm run lint      # TypeScript type check
npm run build     # Production frontend build
npm run evidence  # Validate curated samples and write submission artifacts
```
