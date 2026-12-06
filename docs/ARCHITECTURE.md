# BenchForge architecture

## System shape

```text
React workspace
  ├─ Packages catalog / inspector / candidate evaluator
  ├─ Repository and baseline view
  ├─ Pipeline generator / evidence export
  └─ Methodology and limitations
        │ JSON over /api
        ▼
Express API
  ├─ In-memory fixture registry
  ├─ Gemini task synthesis and bounded repair
  └─ Five-gate validation and candidate evaluation
        │
        ├─ Pinned fixture source + existing regression suite
        ├─ Generated reference implementation + feature suite
        └─ Mutant implementations
                ▼
        TypeScript transpile → virtual module map → test runner
```

## Main data flow

1. The user selects a repository fixture, behavioral axis, difficulty, and optional directive.
2. `POST /api/pipeline/generate` validates the repository and input choices.
3. `generateAndValidateTaskPackage` analyzes the pinned entry file, requests schema-constrained task output from Gemini, hydrates the package with repository metadata, then validates it.
4. If a gate fails, the pipeline may request one repair using diagnostics. It returns the package, gate report, stage timings, and whether repair was attempted.
5. The UI shows the package and evidence; the user may inspect it, evaluate candidate code, or export a JSON package.

## Validation contract

| Gate | Assertion |
|---|---|
| Baseline repository healthy | Existing regression tests pass on the pinned base source |
| Fail-to-pass | At least one new feature test fails against the unmodified source |
| Reference solvability | All feature tests pass against the reference implementation |
| Regression protection | Existing regression tests still pass against the reference implementation |
| Fault-detection strength | Every supplied behavioral mutant is caught by feature tests |

All five gates must pass for `overallPassed` to be true. Reports include case-level outcomes and durations for review.

## Reuse and extension points

- `RepositorySnapshot` (`src/lib/types.ts`) is the repository adapter contract. It currently stores source files and one regression test file as strings.
- `TaskPackage` is the exportable benchmark package contract. It pins `baseVersionTag` and `baseCommitSha`.
- `src/lib/repositories.ts` and `src/lib/samplePackages.ts` provide deterministic examples without requiring a model API.
- The Gemini adapter can be replaced or supplemented by another provider while preserving the package schema and validator.

## Runtime and safety boundary

The runner transpiles TypeScript in memory and resolves only virtual relative modules. Tests run in a Node `vm.Context` with a timeout and no exposed `require` for built-ins. This is adequate for a controlled prototype over trusted fixtures, but `vm` is not a security boundary against malicious code. A public service must move execution into a disposable OS/container sandbox with CPU, memory, process, filesystem, and network restrictions.

## State and reproducibility

Curated fixtures are static. Generated packages currently live in browser state until exported; there is no database or server persistence. Evidence generation re-runs the bundled curated packages and writes machine-readable reports locally. Package exports include timestamps, so output files can differ in timestamp while behavioral results remain deterministic.
