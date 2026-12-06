import { transformSync } from 'esbuild';
import vm from 'node:vm';
import path from 'node:path';
import type {
  CandidateEvaluationReport,
  GateCheckResult,
  MutantValidationResult,
  ProblemVerificationReport,
  RepositorySnapshot,
  SuiteRunResult,
  TaskPackage,
  TestCaseResult,
  ValidationReport,
} from './types.ts';

const SANDBOX_TIMEOUT_MS = 1200;

function normalizeVirtualPath(filePath: string): string {
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '');
  return path.posix.normalize(cleaned);
}

function createSafeAssert() {
  const deepEqualCheck = (a: unknown, b: unknown): boolean => {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
      return false;
    }
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      return a.every((item, idx) => deepEqualCheck(item, b[idx]));
    }
    const keysA = Object.keys(a as Record<string, unknown>);
    const keysB = Object.keys(b as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    return keysA.every((key) =>
      deepEqualCheck((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]),
    );
  };

  const assertFn = (value: unknown, message?: string) => {
    if (!value) {
      throw new Error(message ?? `Expected truthy value, received ${JSON.stringify(value)}`);
    }
  };

  return Object.assign(assertFn, {
    equal(actual: unknown, expected: unknown, message?: string) {
      if (!Object.is(actual, expected)) {
        throw new Error(
          message ?? `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      }
    },
    strictEqual(actual: unknown, expected: unknown, message?: string) {
      if (!Object.is(actual, expected)) {
        throw new Error(
          message ?? `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      }
    },
    notEqual(actual: unknown, unexpected: unknown, message?: string) {
      if (Object.is(actual, unexpected)) {
        throw new Error(message ?? `Expected value not to equal ${JSON.stringify(unexpected)}`);
      }
    },
    notStrictEqual(actual: unknown, unexpected: unknown, message?: string) {
      if (Object.is(actual, unexpected)) {
        throw new Error(message ?? `Expected value not to equal ${JSON.stringify(unexpected)}`);
      }
    },
    deepEqual(actual: unknown, expected: unknown, message?: string) {
      if (!deepEqualCheck(actual, expected)) {
        throw new Error(
          message ??
            `Deep equality failed. Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      }
    },
    deepStrictEqual(actual: unknown, expected: unknown, message?: string) {
      if (!deepEqualCheck(actual, expected)) {
        throw new Error(
          message ??
            `Deep equality failed. Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      }
    },
    ok(value: unknown, message?: string) {
      assertFn(value, message);
    },
    throws(fn: () => unknown, message?: string | RegExp | Error) {
      let threw = false;
      let caught: unknown;
      try {
        fn();
      } catch (err) {
        threw = true;
        caught = err;
      }
      if (!threw) {
        throw new Error(
          typeof message === 'string'
            ? message
            : 'Expected function to throw an error, but it did not throw',
        );
      }
      if (message instanceof RegExp) {
        const msg = caught instanceof Error ? caught.message : String(caught);
        if (!message.test(msg)) {
          throw new Error(`Expected error matching ${message}, received "${msg}"`);
        }
      }
    },
    fail(message?: string) {
      throw new Error(message ?? 'Assertion failed');
    },
    __deepEqualCheck: deepEqualCheck,
  });
}

function createSafeExpect(safeAssert: ReturnType<typeof createSafeAssert>) {
  const buildMatchers = (actual: unknown, negated: boolean) => {
    const check = (cond: boolean, msg: string) => {
      if (negated ? cond : !cond) {
        throw new Error(negated ? `Expected NOT: ${msg}` : msg);
      }
    };
    return {
      toBe(expected: unknown) {
        check(Object.is(actual, expected), `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
      },
      toEqual(expected: unknown) {
        check(
          safeAssert.__deepEqualCheck(actual, expected),
          `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      },
      toStrictEqual(expected: unknown) {
        check(
          safeAssert.__deepEqualCheck(actual, expected),
          `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`,
        );
      },
      toBeTruthy() {
        check(Boolean(actual), `Expected truthy value, received ${JSON.stringify(actual)}`);
      },
      toBeFalsy() {
        check(!actual, `Expected falsy value, received ${JSON.stringify(actual)}`);
      },
      toBeNull() {
        check(actual === null, `Expected null, received ${JSON.stringify(actual)}`);
      },
      toBeUndefined() {
        check(actual === undefined, `Expected undefined, received ${JSON.stringify(actual)}`);
      },
      toBeDefined() {
        check(actual !== undefined, 'Expected value to be defined');
      },
      toContain(item: unknown) {
        const contains =
          typeof actual === 'string'
            ? actual.includes(String(item))
            : Array.isArray(actual)
              ? actual.some((el) => safeAssert.__deepEqualCheck(el, item))
              : false;
        check(contains, `Expected ${JSON.stringify(actual)} to contain ${JSON.stringify(item)}`);
      },
      toHaveLength(len: number) {
        const actualLen = (actual as { length?: number } | null)?.length;
        check(actualLen === len, `Expected length ${len}, received ${String(actualLen)}`);
      },
      toBeGreaterThan(n: number) {
        check(typeof actual === 'number' && actual > n, `Expected ${String(actual)} > ${n}`);
      },
      toBeGreaterThanOrEqual(n: number) {
        check(typeof actual === 'number' && actual >= n, `Expected ${String(actual)} >= ${n}`);
      },
      toBeLessThan(n: number) {
        check(typeof actual === 'number' && actual < n, `Expected ${String(actual)} < ${n}`);
      },
      toBeLessThanOrEqual(n: number) {
        check(typeof actual === 'number' && actual <= n, `Expected ${String(actual)} <= ${n}`);
      },
      toMatch(pattern: RegExp | string) {
        const str = String(actual);
        const matched = typeof pattern === 'string' ? str.includes(pattern) : pattern.test(str);
        check(matched, `Expected "${str}" to match ${String(pattern)}`);
      },
      toThrow(expected?: string | RegExp) {
        if (typeof actual !== 'function') {
          throw new Error('expect(...).toThrow() requires a function');
        }
        let threw = false;
        let caught: unknown;
        try {
          (actual as () => unknown)();
        } catch (err) {
          threw = true;
          caught = err;
        }
        const msg = caught instanceof Error ? caught.message : String(caught);
        const matches =
          threw &&
          (!expected ||
            (typeof expected === 'string' ? msg.includes(expected) : expected.test(msg)));
        check(matches, expected ? `Expected function to throw matching ${String(expected)}, got "${msg}"` : 'Expected function to throw');
      },
      toThrowError(expected?: string | RegExp) {
        if (typeof actual !== 'function') {
          throw new Error('expect(...).toThrowError() requires a function');
        }
        let threw = false;
        let caught: unknown;
        try {
          (actual as () => unknown)();
        } catch (err) {
          threw = true;
          caught = err;
        }
        const msg = caught instanceof Error ? caught.message : String(caught);
        const matches =
          threw &&
          (!expected ||
            (typeof expected === 'string' ? msg.includes(expected) : expected.test(msg)));
        check(matches, expected ? `Expected function to throw matching ${String(expected)}, got "${msg}"` : 'Expected function to throw');
      },
      toBeInstanceOf(ctor: new (...args: unknown[]) => unknown) {
        check(
          typeof ctor === 'function' && actual instanceof ctor,
          `Expected value to be instance of ${ctor?.name ?? 'constructor'}`,
        );
      },
      toBeNaN() {
        check(typeof actual === 'number' && Number.isNaN(actual), `Expected NaN, received ${String(actual)}`);
      },
      toBeCloseTo(expected: number, numDigits = 2) {
        const diff = typeof actual === 'number' ? Math.abs(expected - actual) : Infinity;
        const tol = Math.pow(10, -numDigits) / 2;
        check(diff < tol, `Expected ${String(actual)} to be close to ${expected}`);
      },
      toMatchObject(subset: Record<string, unknown>) {
        const isObj = typeof actual === 'object' && actual !== null;
        const matches =
          isObj &&
          Object.entries(subset).every(([k, v]) =>
            safeAssert.__deepEqualCheck((actual as Record<string, unknown>)[k], v),
          );
        check(matches, `Expected ${JSON.stringify(actual)} to match ${JSON.stringify(subset)}`);
      },
    };
  };

  return (actual: unknown) => ({
    ...buildMatchers(actual, false),
    not: buildMatchers(actual, true),
  });
}

function compileTypeScriptToCjs(code: string, filename: string): string {
  const lower = filename.toLowerCase();
  const loader = lower.endsWith('.json')
    ? 'json'
    : lower.endsWith('.tsx') || lower.endsWith('.jsx')
      ? 'tsx'
      : 'ts';
  const result = transformSync(code, {
    loader,
    format: 'cjs',
    target: 'es2022',
    sourcefile: filename,
  });
  return result.code;
}

export function runTestSuiteInSandbox(
  suiteName: string,
  virtualFiles: Record<string, string>,
  testFilePath: string,
  testCode: string,
): SuiteRunResult {
  const startAll = performance.now();
  const normalizedFiles = new Map<string, string>();
  for (const [filePath, content] of Object.entries(virtualFiles)) {
    normalizedFiles.set(normalizeVirtualPath(filePath), content);
  }

  const compiledCache = new Map<string, string>();
  const compileVirtualFile = (normalizedPath: string): string => {
    const cached = compiledCache.get(normalizedPath);
    if (cached !== undefined) return cached;
    const raw = normalizedFiles.get(normalizedPath);
    if (raw === undefined) {
      throw new Error(`Virtual file "${normalizedPath}" not found`);
    }
    const compiled = compileTypeScriptToCjs(raw, normalizedPath);
    compiledCache.set(normalizedPath, compiled);
    return compiled;
  };

  let compiledTest: string;
  try {
    compiledTest = compileTypeScriptToCjs(testCode, testFilePath);
  } catch (err) {
    return {
      suiteName,
      passed: false,
      total: 0,
      passedCount: 0,
      failedCount: 1,
      durationMs: Math.round((performance.now() - startAll) * 10) / 10,
      compileError: `Test compilation error: ${err instanceof Error ? err.message : String(err)}`,
      cases: [],
    };
  }

  const moduleExportsCache = new Map<string, unknown>();
  const registeredTests: Array<{ name: string; fn: () => void }> = [];
  const suiteStack: string[] = [];
  const beforeEachStack: Array<() => void> = [];
  const safeAssert = createSafeAssert();
  const safeExpect = createSafeExpect(safeAssert);

  const registerTest = (name: string, fn: () => void) => {
    const fullName = suiteStack.length > 0 ? `${suiteStack.join(' > ')} > ${name}` : name;
    const hooks = [...beforeEachStack];
    registeredTests.push({
      name: fullName,
      fn: () => {
        for (const hook of hooks) hook();
        fn();
      },
    });
  };

  const registerDescribe = (name: string, fn: () => void) => {
    suiteStack.push(name);
    const prevHookLen = beforeEachStack.length;
    try {
      fn();
    } finally {
      beforeEachStack.length = prevHookLen;
      suiteStack.pop();
    }
  };

  const registerBeforeEach = (fn: () => void) => {
    beforeEachStack.push(fn);
  };

  const sandboxGlobals: Record<string, unknown> = {
    Math,
    Date,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Error,
    TypeError,
    RangeError,
    SyntaxError,
    Promise,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    structuredClone,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    Infinity,
    NaN,
    undefined,
    console: {
      log: () => {},
      warn: () => {},
      error: () => {},
    },
    assert: safeAssert,
    expect: safeExpect,
    test: registerTest,
    it: registerTest,
    describe: registerDescribe,
    beforeEach: registerBeforeEach,
  };

  const context = vm.createContext(sandboxGlobals, {
    codeGeneration: { strings: false, wasm: false },
  });

  const virtualBuiltins: Record<string, unknown> = {
    'node:test': Object.assign(registerTest, {
      default: registerTest,
      test: registerTest,
      it: registerTest,
      describe: registerDescribe,
      suite: registerDescribe,
      beforeEach: registerBeforeEach,
    }),
    'node:assert': safeAssert,
    'node:assert/strict': safeAssert,
    vitest: {
      test: registerTest,
      it: registerTest,
      describe: registerDescribe,
      beforeEach: registerBeforeEach,
      expect: safeExpect,
    },
    '@jest/globals': {
      test: registerTest,
      it: registerTest,
      describe: registerDescribe,
      beforeEach: registerBeforeEach,
      expect: safeExpect,
    },
  };

  const resolveVirtualModule = (fromFile: string, request: string): string => {
    if (!request.startsWith('.')) {
      throw new Error(`Module "${request}" is blocked in isolated sandbox`);
    }
    const baseDir = path.posix.dirname(normalizeVirtualPath(fromFile));
    const joined = normalizeVirtualPath(path.posix.join(baseDir, request));
    const stem = joined.replace(/\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i, '');
    const candidates = [
      joined,
      `${joined}.ts`,
      `${joined}.tsx`,
      `${joined}.js`,
      `${joined}.jsx`,
      `${joined}.mjs`,
      `${joined}.mts`,
      `${stem}.ts`,
      `${stem}.tsx`,
      `${stem}.mts`,
      `${stem}.js`,
      `${joined}/index.ts`,
      `${joined}/index.tsx`,
      `${joined}/index.js`,
    ];
    for (const candidate of candidates) {
      if (normalizedFiles.has(candidate)) {
        return candidate;
      }
    }
    throw new Error(`Virtual module "${request}" not found from "${fromFile}"`);
  };

  const loadVirtualModule = (filePath: string): unknown => {
    const normalized = normalizeVirtualPath(filePath);
    if (moduleExportsCache.has(normalized)) {
      return moduleExportsCache.get(normalized);
    }
    const code = compileVirtualFile(normalized);
    const mod = { exports: {} as Record<string, unknown> };
    moduleExportsCache.set(normalized, mod.exports);

    const localRequire = (req: string) => {
      if (Object.prototype.hasOwnProperty.call(virtualBuiltins, req)) {
        return virtualBuiltins[req];
      }
      const target = resolveVirtualModule(normalized, req);
      return loadVirtualModule(target);
    };

    const wrapped = `(function(exports, require, module) {\n${code}\n})`;
    const script = new vm.Script(wrapped, { filename: normalized });
    const runner = script.runInContext(context, { timeout: SANDBOX_TIMEOUT_MS }) as (
      e: unknown,
      r: (req: string) => unknown,
      m: { exports: unknown },
    ) => void;
    runner(mod.exports, localRequire, mod);
    moduleExportsCache.set(normalized, mod.exports);
    return mod.exports;
  };

  // Register test cases
  try {
    const normalizedTestPath = normalizeVirtualPath(testFilePath);
    const mod = { exports: {} as Record<string, unknown> };
    const localRequire = (req: string) => {
      if (Object.prototype.hasOwnProperty.call(virtualBuiltins, req)) {
        return virtualBuiltins[req];
      }
      const target = resolveVirtualModule(normalizedTestPath, req);
      return loadVirtualModule(target);
    };
    const wrappedTest = `(function(exports, require, module) {\n${compiledTest}\n})`;
    const script = new vm.Script(wrappedTest, { filename: normalizedTestPath });
    const runner = script.runInContext(context, { timeout: SANDBOX_TIMEOUT_MS }) as (
      e: unknown,
      r: (req: string) => unknown,
      m: { exports: unknown },
    ) => void;
    runner(mod.exports, localRequire, mod);
  } catch (err) {
    return {
      suiteName,
      passed: false,
      total: 1,
      passedCount: 0,
      failedCount: 1,
      durationMs: Math.round((performance.now() - startAll) * 10) / 10,
      compileError: err instanceof Error ? err.message : String(err),
      cases: [
        {
          name: 'Suite initialization',
          passed: false,
          durationMs: Math.round((performance.now() - startAll) * 10) / 10,
          error: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  if (registeredTests.length === 0) {
    return {
      suiteName,
      passed: false,
      total: 0,
      passedCount: 0,
      failedCount: 1,
      durationMs: Math.round((performance.now() - startAll) * 10) / 10,
      compileError: 'No test(...) cases were registered by the test suite',
      cases: [],
    };
  }

  const cases: TestCaseResult[] = [];
  for (const tc of registeredTests) {
    const tcStart = performance.now();
    try {
      const invokeScript = new vm.Script('__runCase()', { filename: `${testFilePath}#${tc.name}` });
      context.__runCase = tc.fn;
      invokeScript.runInContext(context, { timeout: SANDBOX_TIMEOUT_MS });
      cases.push({
        name: tc.name,
        passed: true,
        durationMs: Math.round((performance.now() - tcStart) * 10) / 10,
      });
    } catch (err) {
      cases.push({
        name: tc.name,
        passed: false,
        durationMs: Math.round((performance.now() - tcStart) * 10) / 10,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const passedCount = cases.filter((c) => c.passed).length;
  const failedCount = cases.length - passedCount;
  return {
    suiteName,
    passed: failedCount === 0 && cases.length > 0,
    total: cases.length,
    passedCount,
    failedCount,
    durationMs: Math.round((performance.now() - startAll) * 10) / 10,
    cases,
  };
}

function buildVirtualFileMap(
  repo: RepositorySnapshot,
  overridePath?: string,
  overrideContent?: string,
): Record<string, string> {
  const files: Record<string, string> = {};
  for (const file of repo.sourceFiles) {
    files[file.path] = file.content;
  }
  if (overridePath && overrideContent !== undefined) {
    files[overridePath] = overrideContent;
  }
  return files;
}

export function runRepoBaselineTests(
  repo: RepositorySnapshot,
  overrideSource?: string,
): SuiteRunResult {
  const files = buildVirtualFileMap(repo, repo.entryFile, overrideSource);
  return runTestSuiteInSandbox(
    `${repo.slug} Baseline Regression Suite`,
    files,
    repo.regressionTestFile.path,
    repo.regressionTestFile.content,
  );
}

export function validateTaskPackage(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
): ValidationReport {
  const startTotal = performance.now();

  const baseFiles = buildVirtualFileMap(repo);
  const referenceFiles = buildVirtualFileMap(repo, pkg.targetFile, pkg.referenceImplementation);

  // Gate 1: Base Repo + Existing Regression Tests -> MUST PASS
  const baselineRegressionSuite = runTestSuiteInSandbox(
    'Baseline Regression Suite',
    baseFiles,
    repo.regressionTestFile.path,
    repo.regressionTestFile.content,
  );

  // Gate 2: Base Repo + New Feature Tests -> MUST FAIL (Fail-to-Pass)
  const failToPassSuite = runTestSuiteInSandbox(
    'Fail-to-Pass Check (Feature Tests on Base Repo)',
    baseFiles,
    'tests/feature.test.ts',
    pkg.featureTests,
  );
  const failToPassPassed = !failToPassSuite.passed;

  // Gate 3: Reference Implementation + New Feature Tests -> MUST PASS
  const referenceFeatureSuite = runTestSuiteInSandbox(
    'Reference Feature Test Suite',
    referenceFiles,
    'tests/feature.test.ts',
    pkg.featureTests,
  );

  // Gate 4: Reference Implementation + Existing Regression Tests -> MUST PASS
  const referenceRegressionSuite = runTestSuiteInSandbox(
    'Reference Regression Guard Suite',
    referenceFiles,
    repo.regressionTestFile.path,
    repo.regressionTestFile.content,
  );

  // Gate 5: Fault-Injection Mutants + New Feature Tests -> ALL MUTANTS MUST BE KILLED (FAIL)
  const mutantResults: MutantValidationResult[] = pkg.mutants.map((mutant) => {
    const mutantFiles = buildVirtualFileMap(repo, pkg.targetFile, mutant.mutatedCode);
    const run = runTestSuiteInSandbox(
      `Mutant ${mutant.id}`,
      mutantFiles,
      'tests/feature.test.ts',
      pkg.featureTests,
    );
    const killed = !run.passed;
    return {
      mutantId: mutant.id,
      label: mutant.label,
      faultCategory: mutant.faultCategory,
      description: mutant.description,
      killed,
      failedTests: run.cases.filter((c) => !c.passed).map((c) => c.name),
      durationMs: run.durationMs,
      compileError: run.compileError,
    };
  });

  const killedCount = mutantResults.filter((m) => m.killed).length;
  const mutationGatePassed = mutantResults.length > 0 && killedCount === mutantResults.length;
  const mutationDuration =
    Math.round(mutantResults.reduce((sum, m) => sum + m.durationMs, 0) * 10) / 10;

  const gates: GateCheckResult[] = [
    {
      id: 'baseline_regression',
      label: 'Baseline Repository Healthy',
      expected: 'Existing regression suite passes on base snapshot',
      passed: baselineRegressionSuite.passed,
      detail: `${baselineRegressionSuite.passedCount}/${baselineRegressionSuite.total} regression tests passed`,
      durationMs: baselineRegressionSuite.durationMs,
    },
    {
      id: 'fail_to_pass',
      label: 'Fail-to-Pass Verification',
      expected: 'New feature tests fail against unmodified base snapshot',
      passed: failToPassPassed,
      detail: failToPassPassed
        ? `Confirmed missing feature (${failToPassSuite.failedCount}/${Math.max(1, failToPassSuite.total)} failed on base)`
        : 'Feature tests unexpectedly passed on unmodified base repo',
      durationMs: failToPassSuite.durationMs,
    },
    {
      id: 'reference_feature',
      label: 'Reference Solvability',
      expected: 'Reference implementation passes all feature tests',
      passed: referenceFeatureSuite.passed,
      detail: `${referenceFeatureSuite.passedCount}/${referenceFeatureSuite.total} feature tests passed`,
      durationMs: referenceFeatureSuite.durationMs,
    },
    {
      id: 'reference_regression',
      label: 'Regression Protection',
      expected: 'Reference implementation preserves all existing behaviors',
      passed: referenceRegressionSuite.passed,
      detail: `${referenceRegressionSuite.passedCount}/${referenceRegressionSuite.total} regression tests passed`,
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
      executionMode: 'sandbox-vm',
      nopReward,
      oracleReward,
      nopPassed: baselineRegressionSuite.passed && nopReward === 0,
      oraclePassed: referenceRegressionSuite.passed && oracleReward === 1,
    },
  };
}

export function evaluateCandidateCode(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
  candidateCode: string,
): CandidateEvaluationReport {
  const start = performance.now();
  const candidateFiles = buildVirtualFileMap(repo, pkg.targetFile, candidateCode);

  const featureSuite = runTestSuiteInSandbox(
    'Feature Requirements Suite',
    candidateFiles,
    'tests/feature.test.ts',
    pkg.featureTests,
  );
  const regressionSuite = runTestSuiteInSandbox(
    'Existing Regression Suite',
    candidateFiles,
    repo.regressionTestFile.path,
    repo.regressionTestFile.content,
  );

  return {
    evaluatedAt: new Date().toISOString(),
    overallPassed: featureSuite.passed && regressionSuite.passed,
    featureSuite,
    regressionSuite,
    totalDurationMs: Math.round((performance.now() - start) * 10) / 10,
  };
}

export function verifyProblemResolution(
  repo: RepositorySnapshot,
  targetFile: string,
  resolvedCode: string,
  verificationTests: string,
): ProblemVerificationReport {
  const start = performance.now();
  const baseFiles = buildVirtualFileMap(repo);
  const resolvedFiles = buildVirtualFileMap(repo, targetFile, resolvedCode);

  const originalProblemSuite = runTestSuiteInSandbox(
    'Problem Reproduction on Original Code',
    baseFiles,
    'tests/problem-verification.test.ts',
    verificationTests,
  );
  const resolvedProblemSuite = runTestSuiteInSandbox(
    'Problem Verification on Resolved Code',
    resolvedFiles,
    'tests/problem-verification.test.ts',
    verificationTests,
  );

  const hasRegressionSuite = repo.regressionTestFile.content.trim().length > 0;
  const resolvedRegressionSuite: SuiteRunResult = hasRegressionSuite
    ? runTestSuiteInSandbox(
        'Existing Regression Suite on Resolved Code',
        resolvedFiles,
        repo.regressionTestFile.path,
        repo.regressionTestFile.content,
      )
    : {
        suiteName: 'Existing Regression Suite (None Supplied)',
        passed: true,
        total: 0,
        passedCount: 0,
        failedCount: 0,
        durationMs: 0,
        cases: [],
      };

  const originalFailsProblemTest = !originalProblemSuite.passed;
  const resolvedPassesProblemTest = resolvedProblemSuite.passed;
  const resolvedPassesRegression = hasRegressionSuite ? resolvedRegressionSuite.passed : true;

  return {
    overallPassed:
      originalFailsProblemTest && resolvedPassesProblemTest && resolvedPassesRegression,
    originalFailsProblemTest,
    resolvedPassesProblemTest,
    resolvedPassesRegression,
    hasRegressionSuite,
    originalProblemSuite,
    resolvedProblemSuite,
    resolvedRegressionSuite,
    durationMs: Math.round((performance.now() - start) * 10) / 10,
  };
}
