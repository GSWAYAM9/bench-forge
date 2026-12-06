# Track 1 MVP plan and status

## Challenge interpretation

Track 1 asks for a reusable pipeline that derives realistic feature-development tasks from an existing codebase. Each task needs clear requirements, a working reference solution, feature tests, and regression protection. The differentiator is demonstrated reliability and behavioral diversity, rather than a large number of generated prompts.

Judging weights: working implementation 25%; accuracy and validation 25%; meaningful variation 20%; originality and engineering 15%; practical impact and clarity 15%.

## MVP slices

| Phase | MVP outcome | Status in this repository |
|---|---|---|
| 1. Repository inputs | Version-pinned repository snapshots with source and baseline regression tests | Implemented as three synthetic TypeScript fixtures in `src/lib/repositories.ts`; organizer repository/interface was not present |
| 2. Task representation | Versioned package shape with requirements, reference code, feature tests, and mutants | Implemented in `src/lib/types.ts` and sample data |
| 3. Task generation | Reusable generation flow driven by repo, behavioral axis, difficulty, and optional directive | Implemented with Gemini structured output in `src/server/geminiGenerator.ts` |
| 4. Reliability checks | Run baseline, fail-to-pass, reference feature, reference regression, and mutant-killing gates | Implemented in `src/lib/sandboxRunner.ts` |
| 5. Variation | Compare package behavior across axes and summarize pairwise behavioral distance | Implemented in `src/lib/variationAnalyzer.ts`; four curated samples cover four axes |
| 6. Demo and export | Browse, inspect, validate, evaluate candidate code, and export package JSON | Implemented in the React app and Express endpoints |
| 7. Submission packaging | Repeatable evidence artifacts, setup/run instructions, technical explanation, and dashboard checklist | Documentation and evidence generator added for this submission |

## What's already built

- Full-stack React/Express application with package catalog, repository browser, generator, package inspector, methodology page, and candidate evaluator.
- Three fixture repositories with baseline regression suites.
- Four hand-prepared sample tasks with reference implementations, feature tests, and mutants.
- Gemini task synthesis with JSON schema, model fallback, bounded retry, one repair pass, and 5-gate validation.
- JSON export includes package plus repository snapshot metadata.

## Remaining steps before claiming organizer compatibility

1. Import the organizer-provided repository and task-interface contract when available.
2. Add a repository adapter for its source layout, test command, and dependency/runtime needs.
3. Generate and validate a task against that target, then record the run in evidence.
4. Review the generated package manually for ambiguity, leakage, and meaningful novelty.
5. Upload source, outputs, evidence, technical explanation, and demo through the Participant Dashboard.

## MVP success criteria

- A clean install starts the application using the documented commands.
- A no-key demo can inspect and validate seeded packages and export their JSON.
- Live synthesis can produce a package with a pinned base version and all required task fields.
- A package passes all five gates before it is presented as validated.
- The evidence bundle records per-gate runs and pairwise variation across multiple samples.

## Known limits

The current sample repositories are illustrative fixtures, not the organizer-supplied codebase. The sandbox is a lightweight in-process runner for deterministic pure TypeScript modules and is not a hardened hostile-code boundary. Gemini output is variable and requires a configured key and human review.
