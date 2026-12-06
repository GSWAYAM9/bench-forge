import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  CandidateEvaluationReport,
  GateCheckResult,
  MutantValidationResult,
  RepositorySnapshot,
  SuiteRunResult,
  TaskPackage,
  TestCaseResult,
  ValidationReport,
} from '../lib/types.ts';

const execFileAsync = promisify(execFile);

const repoLocks = new Map<string, Promise<unknown>>();

function withRepoLock<T>(repoKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(repoKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  repoLocks.set(
    repoKey,
    next.catch(() => {}),
  );
  return next;
}

interface VitestJsonAssertion {
  fullName?: string;
  title?: string;
  status?: string;
  duration?: number;
  failureMessages?: string[];
}

interface VitestJsonSuite {
  name?: string;
  status?: string;
  message?: string;
  assertionResults?: VitestJsonAssertion[];
}

interface VitestJsonOutput {
  success?: boolean;
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  testResults?: VitestJsonSuite[];
}

function parseVitestJsonOutput(
  suiteName: string,
  stdout: string,
  stderr: string,
  durationMs: number,
  exitCode: number,
): SuiteRunResult {
  const jsonStart = stdout.indexOf('{"numTotalTestSuites":');
  if (jsonStart !== -1) {
    const rawJson = stdout.slice(jsonStart).trim();
    try {
      const parsed = JSON.parse(rawJson) as VitestJsonOutput;
      const cases: TestCaseResult[] = [];
      for (const suite of parsed.testResults ?? []) {
        for (const assertion of suite.assertionResults ?? []) {
          cases.push({
            name: assertion.fullName || assertion.title || 'Unnamed test',
            passed: assertion.status === 'passed',
            durationMs: Math.round((assertion.duration ?? 0) * 10) / 10,
            error:
              assertion.failureMessages && assertion.failureMessages.length > 0
                ? assertion.failureMessages.join('\n').slice(0, 600)
                : undefined,
          });
        }
        if (
          (!suite.assertionResults || suite.assertionResults.length === 0) &&
          suite.status === 'failed' &&
          suite.message
        ) {
          cases.push({
            name: path.posix.basename(suite.name || 'Suite'),
            passed: false,
            durationMs: 0,
            error: suite.message.slice(0, 600),
          });
        }
      }
      const passedCount = cases.filter((c) => c.passed).length;
      const failedCount = cases.length - passedCount;
      const suiteCompileErr =
        cases.length === 0 && !parsed.success
          ? (parsed.testResults?.[0]?.message || stderr || stdout).slice(0, 800)
          : undefined;
      return {
        suiteName,
        passed: Boolean(parsed.success) && failedCount === 0 && cases.length > 0,
        total: cases.length,
        passedCount,
        failedCount,
        durationMs: Math.round(durationMs * 10) / 10,
        compileError: suiteCompileErr,
        cases,
      };
    } catch {
      // Fall through to raw failure formatting
    }
  }

  return {
    suiteName,
    passed: exitCode === 0,
    total: 0,
    passedCount: 0,
    failedCount: exitCode === 0 ? 0 : 1,
    durationMs: Math.round(durationMs * 10) / 10,
    compileError: (stderr || stdout || `Vitest exited with code ${exitCode}`).slice(0, 1000),
    cases: [],
  };
}

async function execVitestFile(
  repoDir: string,
  suiteName: string,
  testRelPath: string,
): Promise<SuiteRunResult> {
  const start = performance.now();
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  try {
    const { stdout, stderr } = await execFileAsync(
      pnpmCmd,
      ['exec', 'vitest', 'run', testRelPath, '--reporter=json', '--no-color'],
      {
        cwd: repoDir,
        timeout: 90000,
        maxBuffer: 8 * 1024 * 1024,
        shell: process.platform === 'win32',
        env: { ...process.env, CI: 'true', NO_COLOR: '1' },
      },
    );
    return parseVitestJsonOutput(suiteName, stdout, stderr, performance.now() - start, 0);
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
    return parseVitestJsonOutput(
      suiteName,
      e.stdout ?? '',
      e.stderr ?? e.message ?? '',
      performance.now() - start,
      typeof e.code === 'number' ? e.code : 1,
    );
  }
}

export function getFeatureTestRelativePath(targetFile: string): string {
  if (targetFile.startsWith('packages/zod/src/v4/')) {
    return 'packages/zod/src/v4/classic/tests/__benchforge_feature.test.ts';
  }
  if (targetFile.startsWith('packages/zod/src/v3/')) {
    return 'packages/zod/src/v3/tests/__benchforge_feature.test.ts';
  }
  return 'tests/__benchforge_feature.test.ts';
}

export async function runVitestBaseline(
  repo: RepositorySnapshot,
  overrideSource?: string,
): Promise<SuiteRunResult> {
  if (!repo.localPath) {
    throw new Error(`Repository ${repo.slug} does not have a local clone path for Vitest.`);
  }
  const repoDir = repo.localPath;
  return withRepoLock(repoDir, async () => {
    const targetAbs = path.join(repoDir, repo.entryFile);
    const original = await readFile(targetAbs, 'utf8');
    try {
      if (overrideSource !== undefined) {
        await writeFile(targetAbs, overrideSource, 'utf8');
      }
      return await execVitestFile(
        repoDir,
        `${repo.slug} Baseline Vitest Suite`,
        repo.regressionTestFile.path,
      );
    } finally {
      if (overrideSource !== undefined) {
        await writeFile(targetAbs, original, 'utf8');
      }
    }
  });
}

export async function createGitUnifiedPatch(
  repoDir: string,
  targetRelPath: string,
  modifiedContent: string,
): Promise<string> {
  return withRepoLock(repoDir, async () => {
    const targetAbs = path.join(repoDir, targetRelPath);
    const original = await readFile(targetAbs, 'utf8');
    try {
      await writeFile(targetAbs, modifiedContent, 'utf8');
      const { stdout } = await execFileAsync('git', ['-C', repoDir, 'diff', '--', targetRelPath], {
        maxBuffer: 4 * 1024 * 1024,
      });
      return stdout;
    } finally {
      await writeFile(targetAbs, original, 'utf8');
    }
  });
}

export async function validateTaskPackageWithVitest(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
): Promise<ValidationReport> {
  if (!repo.localPath) {
    throw new Error(`Repository ${repo.slug} does not have a local clone path for Vitest.`);
  }
  const repoDir = repo.localPath;

  return withRepoLock(repoDir, async () => {
    const startTotal = performance.now();
    const targetAbs = path.join(repoDir, pkg.targetFile);
    const originalTarget = await readFile(targetAbs, 'utf8');
    const featureTestRel = getFeatureTestRelativePath(pkg.targetFile);
    const featureTestAbs = path.join(repoDir, featureTestRel);

    try {
      await writeFile(featureTestAbs, pkg.featureTests, 'utf8');

      // Gate 1 (nop regression): unmodified repo + existing regression tests -> MUST PASS
      const baselineRegressionSuite = await execVitestFile(
        repoDir,
        'Baseline Regression Suite (Vitest)',
        repo.regressionTestFile.path,
      );

      // Gate 2 (nop feature): unmodified repo + new feature tests -> MUST FAIL
      const failToPassSuite = await execVitestFile(
        repoDir,
        'Fail-to-Pass Check (Feature Tests on Base)',
        featureTestRel,
      );
      const failToPassPassed = !failToPassSuite.passed;

      // Apply Reference Implementation (oracle)
      await writeFile(targetAbs, pkg.referenceImplementation, 'utf8');

      // Gate 3 (oracle feature): reference implementation + new feature tests -> MUST PASS
      const referenceFeatureSuite = await execVitestFile(
        repoDir,
        'Reference Feature Suite (Vitest)',
        featureTestRel,
      );

      // Gate 4 (oracle regression): reference implementation + existing regression tests -> MUST PASS
      const referenceRegressionSuite = await execVitestFile(
        repoDir,
        'Reference Regression Guard Suite (Vitest)',
        repo.regressionTestFile.path,
      );

      // Gate 5: Mutant killing
      const mutantResults: MutantValidationResult[] = [];
      for (const mutant of pkg.mutants) {
        await writeFile(targetAbs, mutant.mutatedCode, 'utf8');
        const run = await execVitestFile(repoDir, `Mutant ${mutant.id}`, featureTestRel);
        mutantResults.push({
          mutantId: mutant.id,
          label: mutant.label,
          faultCategory: mutant.faultCategory,
          description: mutant.description,
          killed: !run.passed,
          failedTests: run.cases.filter((c) => !c.passed).map((c) => c.name),
          durationMs: run.durationMs,
          compileError: run.compileError,
        });
      }

      const killedCount = mutantResults.filter((m) => m.killed).length;
      const mutationGatePassed =
        mutantResults.length > 0 && killedCount === mutantResults.length;
      const mutationDuration =
        Math.round(mutantResults.reduce((sum, m) => sum + m.durationMs, 0) * 10) / 10;

      const gates: GateCheckResult[] = [
        {
          id: 'baseline_regression',
          label: 'Baseline Repository Healthy',
          expected: 'Existing regression suite passes on base commit',
          passed: baselineRegressionSuite.passed,
          detail: `${baselineRegressionSuite.passedCount}/${baselineRegressionSuite.total} regression tests passed (Vitest)`,
          durationMs: baselineRegressionSuite.durationMs,
        },
        {
          id: 'fail_to_pass',
          label: 'Fail-to-Pass Verification (nop)',
          expected: 'New feature tests fail against unmodified base commit (reward 0.0)',
          passed: failToPassPassed,
          detail: failToPassPassed
            ? `Confirmed missing feature (${failToPassSuite.failedCount}/${Math.max(1, failToPassSuite.total)} failed on base)`
            : 'Feature tests unexpectedly passed on unmodified base repo',
          durationMs: failToPassSuite.durationMs,
        },
        {
          id: 'reference_feature',
          label: 'Reference Solvability (oracle)',
          expected: 'Reference implementation passes all feature tests (reward 1.0)',
          passed: referenceFeatureSuite.passed,
          detail: `${referenceFeatureSuite.passedCount}/${referenceFeatureSuite.total} feature tests passed (Vitest)`,
          durationMs: referenceFeatureSuite.durationMs,
        },
        {
          id: 'reference_regression',
          label: 'Regression Protection',
          expected: 'Reference implementation preserves all existing behaviors',
          passed: referenceRegressionSuite.passed,
          detail: `${referenceRegressionSuite.passedCount}/${referenceRegressionSuite.total} regression tests passed (Vitest)`,
          durationMs: referenceRegressionSuite.durationMs,
        },
        {
          id: 'mutation_killing',
          label: 'Fault-Detection Strength',
          expected: 'Feature tests catch every injected behavioral mutant',
          passed: mutationGatePassed,
          detail:
            mutantResults.length > 0
              ? `${killedCount}/${mutantResults.length} behavioral mutants killed`
              : 'No mutants supplied',
          durationMs: mutationDuration,
        },
      ];

      const gatesPassed = gates.filter((g) => g.passed).length;

      const nopReward =
        !baselineRegressionSuite.passed
          ? 0.0
          : failToPassSuite.total > 0 && failToPassSuite.passed
            ? 1.0
            : failToPassSuite.total > 0
              ? Math.round((failToPassSuite.passedCount / failToPassSuite.total) * 100) / 100
              : 0.0;

      const oracleReward =
        !referenceRegressionSuite.passed
          ? 0.0
          : referenceFeatureSuite.passed
            ? 1.0
            : referenceFeatureSuite.total > 0
              ? Math.round((referenceFeatureSuite.passedCount / referenceFeatureSuite.total) * 100) /
                100
              : 0.0;

      return {
        packageId: pkg.id,
        validatedAt: new Date().toISOString(),
        overallPassed: gatesPassed === gates.length,
        gatesPassed,
        totalGates: gates.length,
        totalDurationMs: Math.round((performance.now() - startTotal) * 10) / 10,
        gates,
        baselineRegressionSuite,
        failToPassSuite,
        referenceFeatureSuite,
        referenceRegressionSuite,
        mutantResults,
        harborMatrix: {
          executionMode: 'vitest-native',
          nopReward,
          oracleReward,
          nopPassed: baselineRegressionSuite.passed && nopReward === 0,
          oraclePassed: referenceRegressionSuite.passed && oracleReward === 1,
        },
      };
    } finally {
      await writeFile(targetAbs, originalTarget, 'utf8');
      await rm(featureTestAbs, { force: true }).catch(() => {});
    }
  });
}

export async function evaluateCandidateWithVitest(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
  candidateCode: string,
): Promise<CandidateEvaluationReport> {
  if (!repo.localPath) {
    throw new Error(`Repository ${repo.slug} does not have a local clone path for Vitest.`);
  }
  const repoDir = repo.localPath;

  return withRepoLock(repoDir, async () => {
    const start = performance.now();
    const targetAbs = path.join(repoDir, pkg.targetFile);
    const originalTarget = await readFile(targetAbs, 'utf8');
    const featureTestRel = getFeatureTestRelativePath(pkg.targetFile);
    const featureTestAbs = path.join(repoDir, featureTestRel);

    try {
      await writeFile(targetAbs, candidateCode, 'utf8');
      await writeFile(featureTestAbs, pkg.featureTests, 'utf8');

      const featureSuite = await execVitestFile(
        repoDir,
        'Feature Requirements Suite (Vitest)',
        featureTestRel,
      );
      const regressionSuite = await execVitestFile(
        repoDir,
        'Existing Regression Suite (Vitest)',
        repo.regressionTestFile.path,
      );

      return {
        evaluatedAt: new Date().toISOString(),
        overallPassed: featureSuite.passed && regressionSuite.passed,
        featureSuite,
        regressionSuite,
        totalDurationMs: Math.round((performance.now() - start) * 10) / 10,
      };
    } finally {
      await writeFile(targetAbs, originalTarget, 'utf8');
      await rm(featureTestAbs, { force: true }).catch(() => {});
    }
  });
}
