import { Type } from '@google/genai';
import { verifyProblemResolution } from '../lib/sandboxRunner.ts';
import type {
  PipelineStageLog,
  ProblemResolutionResult,
  ProblemVerificationReport,
  RepositorySnapshot,
} from '../lib/types.ts';
import { generateStructuredJson, getGeminiClient } from './geminiClient.ts';

export interface ResolveProblemInput {
  repo: RepositorySnapshot;
  targetFile: string;
  problemStatement: string;
  errorContext?: string;
}

interface RawResolutionPayload {
  diagnosis: string;
  fixSummary: string[];
  resolvedCode: string;
  verificationTests: string;
}

const PROBLEM_RESOLUTION_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    diagnosis: {
      type: Type.STRING,
      description: 'Clear 1-3 sentence root cause diagnosis of the problem in the target file.',
    },
    fixSummary: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 to 4 concise bullet points describing the exact changes made.',
    },
    resolvedCode: {
      type: Type.STRING,
      description:
        'Complete drop-in TypeScript/JavaScript source replacement for the target file that resolves the problem while preserving existing public APIs and regression tests.',
    },
    verificationTests: {
      type: Type.STRING,
      description:
        'Complete synchronous TypeScript test file importing ONLY the target module using global test(name, fn) and assert.* (no node:test or node:assert imports). Must FAIL on original code and PASS on resolvedCode.',
    },
  },
  required: ['diagnosis', 'fixSummary', 'resolvedCode', 'verificationTests'],
};

function buildSupportingFilesContext(repo: RepositorySnapshot, targetFile: string): string {
  const others = repo.sourceFiles.filter((f) => f.path !== targetFile);
  if (others.length === 0) return '';
  let budget = 14000;
  const parts: string[] = [];
  for (const file of others) {
    if (budget <= 0) break;
    const chunk = file.content.slice(0, Math.min(file.content.length, 4000, budget));
    parts.push(`--- SUPPORTING FILE (${file.path}) ---\n${chunk}`);
    budget -= chunk.length;
  }
  return parts.length > 0 ? `\n${parts.join('\n\n')}\n` : '';
}

function buildResolutionPrompt(input: ResolveProblemInput, originalCode: string): string {
  const targetImportPath =
    '../' + input.targetFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
  const supporting = buildSupportingFilesContext(input.repo, input.targetFile);

  return `You are a principal software engineer resolving a concrete issue or feature problem inside an existing repository.

Repository: ${input.repo.name} (${input.repo.slug}@${input.repo.versionTag})
Target File to Fix: ${input.targetFile}
Problem Statement:
${input.problemStatement}
${input.errorContext ? `\nError / Reproduction Context:\n${input.errorContext}\n` : ''}
--- ORIGINAL TARGET FILE (${input.targetFile}) ---
${originalCode}
${supporting}
--- EXISTING REGRESSION TESTS (${input.repo.regressionTestFile.path}) ---
${input.repo.regressionTestFile.content || '// None supplied.'}

CRITICAL SANDBOX RULES:
1. "resolvedCode" must be a complete, compilable replacement for "${input.targetFile}" that fixes/implements the problem cleanly and preserves all existing exported contracts so existing regression tests continue to pass.
2. In "verificationTests", import ONLY from "${targetImportPath}" (do NOT import node:test, node:assert, fs, or any npm package).
3. Use ONLY pre-injected test globals: test(name, fn) and assert.equal / assert.notEqual / assert.deepEqual / assert.ok / assert.throws.
4. Keep all tests synchronous and deterministic (no setTimeout, no Math.random, no external I/O).
5. "verificationTests" MUST FAIL on the unmodified ORIGINAL TARGET FILE (reproducing the problem!) and MUST PASS on your "resolvedCode".`;
}

function buildRepairPrompt(
  input: ResolveProblemInput,
  previous: RawResolutionPayload,
  report: ProblemVerificationReport,
): string {
  const issues: string[] = [];
  if (!report.originalFailsProblemTest) {
    issues.push(
      'Fail-to-Pass check failed: verificationTests unexpectedly PASSED on the original unmodified code. Make sure verificationTests explicitly test the buggy/missing behavior so they fail before the fix.',
    );
  }
  if (!report.resolvedPassesProblemTest) {
    if (report.resolvedProblemSuite.compileError) {
      issues.push(`Resolved problem test compile error: ${report.resolvedProblemSuite.compileError}`);
    }
    for (const c of report.resolvedProblemSuite.cases.filter((tc) => !tc.passed)) {
      issues.push(`Resolved problem test failed [${c.name}]: ${c.error}`);
    }
  }
  if (!report.resolvedPassesRegression) {
    if (report.resolvedRegressionSuite.compileError) {
      issues.push(`Regression compile error: ${report.resolvedRegressionSuite.compileError}`);
    }
    for (const c of report.resolvedRegressionSuite.cases.filter((tc) => !tc.passed)) {
      issues.push(`Regression test failed [${c.name}]: ${c.error}`);
    }
  }

  return `Your proposed problem resolution failed automated sandbox verification. Fix ONLY what is needed so all verification checks pass.

Verification Diagnostics:
${issues.join('\n') || 'Ensure verificationTests fail on original code and pass on resolvedCode while preserving regression tests.'}

Target File: ${input.targetFile}
Previous JSON:
${JSON.stringify(previous)}

Remember:
- No imports from node:test or node:assert; use globals test(...) and assert.*.
- verificationTests must FAIL on original code and PASS on resolvedCode.
- Existing regression tests must still PASS on resolvedCode.`;
}

export async function resolveRepositoryProblem(
  input: ResolveProblemInput,
): Promise<ProblemResolutionResult> {
  const stages: PipelineStageLog[] = [];
  const ai = getGeminiClient();

  const t0 = performance.now();
  const targetObj = input.repo.sourceFiles.find((f) => f.path === input.targetFile);
  if (!targetObj) {
    throw new Error(`Target file "${input.targetFile}" not found in repository "${input.repo.slug}".`);
  }
  const originalCode = targetObj.content;
  stages.push({
    stage: 'Target Module Inspection',
    status: 'completed',
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
    summary: `Loaded ${input.targetFile} (${originalCode.split('\n').length} lines) from ${input.repo.slug}`,
  });

  const t1 = performance.now();
  const initial = await generateStructuredJson(
    ai,
    buildResolutionPrompt(input, originalCode),
    'You are a principal software engineer diagnosing and resolving bugs/features in TypeScript/JavaScript codebases with rigorous sandbox-verifiable tests. Return strictly valid JSON.',
    PROBLEM_RESOLUTION_SCHEMA,
  );

  let parsed: RawResolutionPayload;
  try {
    parsed = JSON.parse(initial.text) as RawResolutionPayload;
  } catch {
    throw new Error('Failed to parse structured JSON problem resolution from Gemini output.');
  }

  stages.push({
    stage: 'Gemini Diagnosis & Fix Synthesis',
    status: 'completed',
    durationMs: Math.round((performance.now() - t1) * 10) / 10,
    summary: `Synthesized patch & verification tests via ${initial.modelUsed}`,
  });

  const t2 = performance.now();
  let modelUsed = initial.modelUsed;
  let verification = verifyProblemResolution(
    input.repo,
    input.targetFile,
    parsed.resolvedCode,
    parsed.verificationTests,
  );

  const checksPassedInitial = [
    verification.originalFailsProblemTest,
    verification.resolvedPassesProblemTest,
    verification.resolvedPassesRegression,
  ].filter(Boolean).length;

  stages.push({
    stage: 'Sandbox Fix Verification',
    status: verification.overallPassed ? 'completed' : 'warning',
    durationMs: Math.round((performance.now() - t2) * 10) / 10,
    summary: `${checksPassedInitial}/3 verification checks passed on initial patch`,
  });

  let repairAttempted = false;
  if (!verification.overallPassed) {
    repairAttempted = true;
    const t3 = performance.now();
    try {
      const repair = await generateStructuredJson(
        ai,
        buildRepairPrompt(input, parsed, verification),
        'You are repairing a TypeScript/JavaScript fix and its verification tests based on sandbox failure diagnostics. Return strictly valid JSON.',
        PROBLEM_RESOLUTION_SCHEMA,
        initial.modelUsed,
      );
      const repairedParsed = JSON.parse(repair.text) as RawResolutionPayload;
      const repairedVerification = verifyProblemResolution(
        input.repo,
        input.targetFile,
        repairedParsed.resolvedCode,
        repairedParsed.verificationTests,
      );
      parsed = repairedParsed;
      verification = repairedVerification;
      modelUsed = repair.modelUsed;

      const checksAfterRepair = [
        verification.originalFailsProblemTest,
        verification.resolvedPassesProblemTest,
        verification.resolvedPassesRegression,
      ].filter(Boolean).length;

      stages.push({
        stage: 'Sandbox-Guided Repair Pass',
        status: verification.overallPassed ? 'repaired' : 'warning',
        durationMs: Math.round((performance.now() - t3) * 10) / 10,
        summary: `${checksAfterRepair}/3 verification checks passed after repair (${repair.modelUsed})`,
      });
    } catch {
      stages.push({
        stage: 'Sandbox-Guided Repair Pass',
        status: 'warning',
        durationMs: Math.round((performance.now() - t3) * 10) / 10,
        summary: 'Repair pass did not complete; kept initial resolution attempt',
      });
    }
  }

  return {
    id: `FIX-${String(Date.now()).slice(-4)}`,
    repoId: input.repo.id,
    repoSlug: input.repo.slug,
    targetFile: input.targetFile,
    problemStatement: input.problemStatement,
    diagnosis: parsed.diagnosis,
    fixSummary: parsed.fixSummary,
    originalCode,
    resolvedCode: parsed.resolvedCode,
    verificationTests: parsed.verificationTests,
    modelUsed,
    repairAttempted,
    stages,
    verification,
  };
}
