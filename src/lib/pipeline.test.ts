import test from 'node:test';
import assert from 'node:assert/strict';
import { SAMPLE_REPOSITORIES, getRepositoryById } from './repositories';
import { SAMPLE_TASK_PACKAGES } from './samplePackages';
import {
  evaluateCandidateCode,
  runRepoBaselineTests,
  runTestSuiteInSandbox,
  validateTaskPackage,
  verifyProblemResolution,
} from './sandboxRunner';
import { analyzeVariation, computeLineDiff } from './variationAnalyzer';
import { parseGithubRepoInput } from '../server/githubImporter';
import { buildHarborPackageFiles } from '../server/harborExporter';

test('all 3 sample repositories pass their baseline regression test suites', () => {
  for (const repo of SAMPLE_REPOSITORIES) {
    const result = runRepoBaselineTests(repo);
    assert.equal(
      result.passed,
      true,
      `Expected baseline suite for ${repo.slug} to pass, got error: ${result.compileError ?? JSON.stringify(result.cases)}`,
    );
    assert.ok(result.total >= 3, `Expected at least 3 regression tests in ${repo.slug}`);
  }
});

test('all 4 sample task packages pass all 5 validation gates including 100% mutant killing', () => {
  for (const pkg of SAMPLE_TASK_PACKAGES) {
    const repo = getRepositoryById(pkg.repoId);
    assert.ok(repo, `Repository ${pkg.repoId} should exist for ${pkg.id}`);

    const report = validateTaskPackage(pkg, repo);
    assert.equal(
      report.overallPassed,
      true,
      `Expected ${pkg.id} to pass all 5 gates. Gate summary: ${JSON.stringify(report.gates)}`,
    );
    assert.equal(report.gatesPassed, 5);
    assert.equal(report.totalGates, 5);
    assert.ok(report.mutantResults.length >= 2, `Expected >=2 mutants for ${pkg.id}`);
    for (const mutant of report.mutantResults) {
      assert.equal(mutant.killed, true, `Expected mutant ${mutant.mutantId} to be killed`);
    }
  }
});

test('candidate evaluation distinguishes working reference from buggy mutant', () => {
  const pkg = SAMPLE_TASK_PACKAGES[0];
  const repo = getRepositoryById(pkg.repoId)!;

  const refEval = evaluateCandidateCode(pkg, repo, pkg.referenceImplementation);
  assert.equal(refEval.overallPassed, true);

  const mutantEval = evaluateCandidateCode(pkg, repo, pkg.mutants[0].mutatedCode);
  assert.equal(mutantEval.overallPassed, false);
  assert.equal(mutantEval.featureSuite.passed, false);
  assert.equal(mutantEval.regressionSuite.passed, true);
});

test('sandbox blocks unauthorized host module imports and terminates infinite loops', () => {
  const blockedImport = runTestSuiteInSandbox(
    'Host Access Test',
    { 'src/mod.ts': 'import fs from "node:fs"; export const x = fs;' },
    'tests/t.test.ts',
    'import { x } from "../src/mod"; test("blocked", () => { assert.ok(x); });',
  );
  assert.equal(blockedImport.passed, false);
  assert.ok(
    (blockedImport.compileError ?? '').includes('blocked in isolated sandbox'),
    `Expected sandbox block message, got: ${blockedImport.compileError}`,
  );

  const infiniteLoop = runTestSuiteInSandbox(
    'Timeout Guard Test',
    { 'src/loop.ts': 'export function spin() { while (true) {} }' },
    'tests/loop.test.ts',
    'import { spin } from "../src/loop"; test("spins", () => { spin(); });',
  );
  assert.equal(infiniteLoop.passed, false);
  assert.equal(infiniteLoop.cases[0]?.passed, false);
});

test('variation analyzer verifies cross-repo and intra-repo behavioral differentiation', () => {
  const metrics = analyzeVariation(SAMPLE_TASK_PACKAGES);
  assert.equal(metrics.totalPackages, 4);
  assert.equal(metrics.uniqueRepos, 3);
  assert.equal(metrics.uniqueAxes, 4);
  assert.ok(
    metrics.averageBehavioralDistance >= 0.7,
    `Expected high behavioral distance across diverse packages, got ${metrics.averageBehavioralDistance}`,
  );

  // Confirm the two CartCore tasks have distinct behavioral axes and high distance
  const cartPair = metrics.pairwiseSimilarity.find(
    (p) => p.leftId === 'PKG-001' && p.rightId === 'PKG-002',
  );
  assert.ok(cartPair);
  assert.equal(cartPair.sameRepo, true);
  assert.equal(cartPair.axisDiffers, true);
  assert.ok(cartPair.behavioralDistance >= 0.7);
});

test('computeLineDiff accurately marks added and removed lines', () => {
  const diff = computeLineDiff('const a = 1;\nconst b = 2;', 'const a = 1;\nconst b = 3;\nconst c = 4;');
  assert.equal(diff.filter((d) => d.type === 'context').length, 1);
  assert.equal(diff.filter((d) => d.type === 'removed').length, 1);
  assert.equal(diff.filter((d) => d.type === 'added').length, 2);
});

test('sandbox supports .js ESM imports to .ts files and node:test / vitest shims', () => {
  const res = runTestSuiteInSandbox(
    'GitHub Style Test',
    {
      'src/helper.ts': 'export function double(n: number) { return n * 2; }',
      'src/index.ts': 'import { double } from "./helper.js"; export function quad(n: number) { return double(double(n)); }',
    },
    'tests/index.test.ts',
    `import { describe, it, expect } from 'vitest';
     import assert from 'node:assert/strict';
     import { quad } from '../src/index.js';
     describe('quad', () => {
       it('multiplies by 4', () => {
         expect(quad(3)).toBe(12);
         assert.equal(quad(0), 0);
       });
     });`,
  );
  assert.equal(res.passed, true, `Expected sandbox run to pass, got: ${res.compileError}`);
  assert.equal(res.passedCount, 1);
});

test('verifyProblemResolution confirms original fails and resolved code passes without regression', () => {
  const repo = SAMPLE_REPOSITORIES[0];
  const original = repo.sourceFiles.find((f) => f.path === repo.entryFile)!.content;
  const resolved = original.replace(
    'getSummary(): CartSummary {',
    'clear(): void { this.items.clear(); }\n\n  getSummary(): CartSummary {',
  );
  const verification = verifyProblemResolution(
    repo,
    repo.entryFile,
    resolved,
    `import { ShoppingCart } from '../src/cart';
     test('clear empties all items', () => {
       const cart = new ShoppingCart();
       cart.addItem({ sku: 'A', name: 'Item', category: 'general', unitPriceCents: 100, quantity: 2 });
       (cart as unknown as { clear: () => void }).clear();
       assert.equal(cart.getItems().length, 0);
     });`,
  );
  assert.equal(verification.overallPassed, true);
  assert.equal(verification.originalFailsProblemTest, true);
  assert.equal(verification.resolvedPassesProblemTest, true);
  assert.equal(verification.resolvedPassesRegression, true);
});

test('parseGithubRepoInput parses URLs, branch paths, and owner/repo slugs', () => {
  const a = parseGithubRepoInput('https://github.com/octocat/Hello-World.git');
  assert.equal(a.owner, 'octocat');
  assert.equal(a.repo, 'Hello-World');
  assert.equal(a.cloneUrl, 'https://github.com/octocat/Hello-World.git');

  const b = parseGithubRepoInput('https://github.com/vercel/ms/tree/main');
  assert.equal(b.owner, 'vercel');
  assert.equal(b.repo, 'ms');
  assert.equal(b.branch, 'main');

  const c = parseGithubRepoInput('GSWAYAM9/bench-forge');
  assert.equal(c.owner, 'GSWAYAM9');
  assert.equal(c.repo, 'bench-forge');
});

test('buildHarborPackageFiles generates Harbor v0.25.x directory files with base_commit', async () => {
  const pkg = SAMPLE_TASK_PACKAGES[0];
  const repo = {
    ...SAMPLE_REPOSITORIES[0],
    slug: 'colinhacks/zod',
    fullCommitSha: 'ca3c8629c0c2715571f70b44c2433cad3db7fe4e',
    testRunner: 'vitest' as const,
  };
  const files = await buildHarborPackageFiles(pkg, repo);
  assert.ok(files.taskToml.includes('base_commit = "ca3c8629c0c2715571f70b44c2433cad3db7fe4e"'));
  assert.ok(files.instructionMd.includes(pkg.title));
  assert.ok(files.solveSh.includes('git apply'));
  assert.ok(files.testSh.includes('/logs/verifier/reward.txt'));
  assert.ok(files.dockerfile.includes('ca3c8629c0c2715571f70b44c2433cad3db7fe4e'));
  const f2p = JSON.parse(files.failToPassJson) as { tests: string[] };
  const p2p = JSON.parse(files.passToPassJson) as { tests: string[] };
  assert.ok(Array.isArray(f2p.tests) && f2p.tests.length > 0);
  assert.ok(Array.isArray(p2p.tests) && p2p.tests.length > 0);
});
