import { Type } from '@google/genai';
import type {
  PipelineStageLog,
  RepositorySnapshot,
  TaskDifficulty,
  TaskPackage,
  ValidationReport,
  VariationAxis,
} from '../lib/types.ts';
import { validateTaskPackage } from '../lib/sandboxRunner.ts';
import { VARIATION_AXES } from '../lib/variationAnalyzer.ts';
import { generateStructuredJson, getGeminiClient } from './geminiClient.ts';
import { writeHarborPackageToDisk } from './harborExporter.ts';
import {
  getFeatureTestRelativePath,
  validateTaskPackageWithVitest,
} from './vitestRunner.ts';
import path from 'node:path';

export interface GenerateTaskInput {
  repo: RepositorySnapshot;
  variationAxis: VariationAxis;
  difficulty: TaskDifficulty;
  customDirective?: string;
  existingTitles?: string[];
  nextId: string;
}

export interface GeneratedTaskResult {
  taskPackage: TaskPackage;
  validation: ValidationReport;
  stages: PipelineStageLog[];
  repairAttempted: boolean;
}

interface RawGeminiPackage {
  title: string;
  behavioralTags: string[];
  overview: string;
  functionalRules: string[];
  edgeCases: string[];
  acceptanceCriteria: string[];
  outOfScope: string[];
  referenceImplementation: string;
  featureTests: string;
  mutants: Array<{
    label: string;
    faultCategory: string;
    description: string;
    mutatedCode: string;
  }>;
}

const TASK_PACKAGE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    title: { type: Type.STRING, description: 'Concise realistic engineering feature title.' },
    behavioralTags: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 to 5 lowercase kebab-case behavioral tags describing rules/mechanics.',
    },
    overview: { type: Type.STRING, description: 'Clear 1-2 sentence feature problem statement.' },
    functionalRules: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '4 to 5 exact, unambiguous behavioral requirements including method signatures.',
    },
    edgeCases: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '3 concrete edge cases that must be handled cleanly.',
    },
    acceptanceCriteria: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 to 3 measurable acceptance criteria.',
    },
    outOfScope: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: '2 explicit non-goals to keep scope bounded.',
    },
    referenceImplementation: {
      type: Type.STRING,
      description:
        'Complete drop-in TypeScript replacement for the repository entry file that keeps all existing exports/behaviors intact while implementing the new feature.',
    },
    featureTests: {
      type: Type.STRING,
      description:
        'Complete TypeScript test file importing from "../src/<entryBasename>" using global test(name, fn) and assert.equal / assert.deepEqual / assert.ok / assert.throws (do NOT import node:test or node:assert). Must contain 3 to 4 focused tests.',
    },
    mutants: {
      type: Type.ARRAY,
      description:
        'Exactly 2 realistic subtly buggy full-file TypeScript implementations of the entry file that compile and pass existing regression tests, but violate specific requirements so the feature tests MUST catch them.',
      items: {
        type: Type.OBJECT,
        properties: {
          label: { type: Type.STRING },
          faultCategory: { type: Type.STRING },
          description: { type: Type.STRING },
          mutatedCode: { type: Type.STRING },
        },
        required: ['label', 'faultCategory', 'description', 'mutatedCode'],
      },
    },
  },
  required: [
    'title',
    'behavioralTags',
    'overview',
    'functionalRules',
    'edgeCases',
    'acceptanceCriteria',
    'outOfScope',
    'referenceImplementation',
    'featureTests',
    'mutants',
  ],
};

function buildSupportingContext(repo: RepositorySnapshot): string {
  const others = repo.sourceFiles.filter((f) => f.path !== repo.entryFile);
  if (others.length === 0) return '';
  let budget = 14000;
  const snippets: string[] = [];
  for (const file of others) {
    if (budget <= 0) break;
    const chunk = file.content.slice(0, Math.min(file.content.length, 4000, budget));
    snippets.push(`--- SUPPORTING FILE (${file.path}) ---\n${chunk}`);
    budget -= chunk.length;
  }
  return snippets.length > 0 ? `\n${snippets.join('\n\n')}\n` : '';
}

function computeFeatureImportPath(targetFile: string): string {
  const testDir = path.posix.dirname(getFeatureTestRelativePath(targetFile));
  const rel = path.posix.relative(
    testDir,
    targetFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, ''),
  );
  const normalized = rel.startsWith('.') ? rel : `./${rel}`;
  return `${normalized}.js`;
}

function buildGenerationPrompt(input: GenerateTaskInput): string {
  const entrySource = input.repo.sourceFiles.find((f) => f.path === input.repo.entryFile)?.content ?? '';
  const isVitest = input.repo.testRunner === 'vitest' && Boolean(input.repo.localPath);
  const entryImportPath = isVitest
    ? computeFeatureImportPath(input.repo.entryFile)
    : '../' + input.repo.entryFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
  const existingNote =
    input.existingTitles && input.existingTitles.length > 0
      ? `Avoid duplicating or merely renaming these existing tasks:\n- ${input.existingTitles.join('\n- ')}`
      : '';
  const supportingContext = buildSupportingContext(input.repo);

  const runnerRules = isVitest
    ? `CRITICAL EXECUTION RULES (our server validates your output immediately using real Vitest + TypeScript typechecking on ${input.repo.slug}):
1. In featureTests, import from "vitest" (e.g. \`import { expect, test } from "vitest";\`) and import from "${entryImportPath}" (or "zod/v4" if testing exported Zod v4 APIs).
2. Keep the existing exports, signatures, and TypeScript types in ${input.repo.entryFile} 100% compatible so all existing Vitest runtime AND tsc type tests in ${input.repo.regressionTestFile.path} pass.
3. Make sure your feature implementation is strictly a NEW feature or behavioral enhancement (NO bug-fix-only tasks).
4. EVERY test case in featureTests MUST exercise the new feature so that ALL feature tests FAIL on the unmodified base source (Harbor nop reward = 0.0) and ALL PASS on referenceImplementation (Harbor oracle reward = 1.0).
5. Provide 3 to 4 focused deterministic test cases in featureTests.
6. Provide exactly 2 realistic behavioral mutants in "mutants". Each mutant must be a complete compilable TypeScript file for ${input.repo.entryFile} introducing a subtle domain logic bug (e.g. boundary/off-by-one, wrong precedence, missing option propagation, state leakage) that causes at least one feature test to FAIL.
7. Design meaningful behavioral rules aligned with "${input.variationAxis}" rather than superficial renaming.`
    : `CRITICAL EXECUTION RULES (our server validates your output immediately in an isolated TypeScript VM):
1. Do NOT import any external npm packages or Node built-ins (no "node:test", no "node:assert", no "fs").
2. In featureTests, import the target module ONLY from "${entryImportPath}" and use the pre-injected globals:
   - test(name: string, fn: () => void)
   - assert.equal(a, b), assert.notEqual(a, b), assert.deepEqual(a, b), assert.ok(v), assert.throws(() => ...)
3. All tests must be synchronous and deterministic (no setTimeout, no Math.random, no external I/O).
4. Reference implementation MUST preserve 100% backward compatibility with the existing regression tests above.
5. EVERY test case in featureTests MUST exercise the new feature so ALL feature tests FAIL on the unmodified base source (Fail-to-Pass / nop reward = 0.0) and PASS on your referenceImplementation (oracle reward = 1.0).
6. Provide exactly 2 realistic behavioral mutants in "mutants". Each mutant must be a complete compilable TypeScript file for ${input.repo.entryFile} that introduces a subtle domain logic bug (e.g. boundary/off-by-one, wrong precedence, state leakage, non-atomic mutation) that causes at least one feature test to FAIL.
7. Design meaningful behavioral rules aligned with "${input.variationAxis}" rather than superficial field renaming.`;

  return `You are designing a realistic, self-contained coding evaluation task package for an AI coding benchmark.

Target Repository: ${input.repo.name} (${input.repo.slug}@${input.repo.versionTag}, commit ${input.repo.fullCommitSha || input.repo.commitSha})
Entry File: ${input.repo.entryFile}
Required Behavioral Variation Axis: ${input.variationAxis}
Difficulty Level: ${input.difficulty}
${input.customDirective ? `Additional Focus Directive: ${input.customDirective}` : ''}
${existingNote}

--- BASE SOURCE (${input.repo.entryFile}) ---
${entrySource}
${supportingContext}
--- EXISTING REGRESSION TESTS (${input.repo.regressionTestFile.path}) ---
${input.repo.regressionTestFile.content.slice(0, 12000) || '// No existing regression tests supplied.'}

${runnerRules}`;
}

function buildRepairPrompt(
  input: GenerateTaskInput,
  previous: RawGeminiPackage,
  report: ValidationReport,
): string {
  const isVitest = input.repo.testRunner === 'vitest' && Boolean(input.repo.localPath);
  const failedGates = report.gates
    .filter((g) => !g.passed)
    .map((g) => `- ${g.label}: ${g.detail}`)
    .join('\n');

  const testErrors = [
    ...report.referenceFeatureSuite.cases
      .filter((c) => !c.passed)
      .map((c) => `Reference Feature Failure [${c.name}]: ${c.error}`),
    ...report.referenceRegressionSuite.cases
      .filter((c) => !c.passed)
      .map((c) => `Reference Regression Failure [${c.name}]: ${c.error}`),
    ...(report.referenceFeatureSuite.compileError
      ? [`Reference Feature Compile Error: ${report.referenceFeatureSuite.compileError}`]
      : []),
    ...(report.referenceRegressionSuite.compileError
      ? [`Reference Regression Compile Error: ${report.referenceRegressionSuite.compileError}`]
      : []),
    ...report.mutantResults
      .filter((m) => !m.killed)
      .map((m) => `Surviving Mutant [${m.label}]: feature tests failed to catch this bug!`),
  ].join('\n');

  return `Your generated task package failed automated validation. Fix ONLY what is needed so all 5 validation gates pass cleanly.

Failed Gates:
${failedGates}

Exact Diagnostics:
${testErrors || 'Check Fail-to-Pass (nop reward 0.0) and Mutant Killing gates.'}

Previous Package JSON:
${JSON.stringify(previous)}

Remember:
${isVitest ? '- Use vitest imports: `import { expect, test } from "vitest";` and valid relative `.js` ESM imports or `"zod/v4"`.' : '- No imports from node:test or node:assert; use globals test(...) and assert.*.'}
- Reference implementation must pass all feature tests AND all existing regression tests on ${input.repo.entryFile}.
- Feature tests must FAIL on the unmodified base repo and KILL both mutants.`;
}

function hydrateTaskPackage(
  raw: RawGeminiPackage,
  input: GenerateTaskInput,
): TaskPackage {
  return {
    id: input.nextId,
    title: raw.title.trim(),
    repoId: input.repo.id,
    repoSlug: input.repo.slug,
    baseVersionTag: input.repo.versionTag,
    baseCommitSha: input.repo.fullCommitSha || input.repo.commitSha,
    variationAxis: input.variationAxis,
    difficulty: input.difficulty,
    createdAt: new Date().toISOString(),
    origin: 'Gemini Pipeline',
    targetFile: input.repo.entryFile,
    behavioralTags: raw.behavioralTags.slice(0, 5),
    requirements: {
      overview: raw.overview,
      functionalRules: raw.functionalRules,
      edgeCases: raw.edgeCases,
      acceptanceCriteria: raw.acceptanceCriteria,
      outOfScope: raw.outOfScope,
    },
    referenceImplementation: raw.referenceImplementation,
    featureTests: raw.featureTests,
    mutants: raw.mutants.slice(0, 3).map((m, idx) => ({
      id: `MUT-${input.nextId.replace('PKG-', '')}-${String.fromCharCode(65 + idx)}`,
      label: m.label,
      faultCategory: m.faultCategory,
      description: m.description,
      mutatedCode: m.mutatedCode,
    })),
  };
}

async function runValidationForRepo(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
): Promise<ValidationReport> {
  if (repo.testRunner === 'vitest' && repo.localPath) {
    return validateTaskPackageWithVitest(pkg, repo);
  }
  return validateTaskPackage(pkg, repo);
}

export async function generateAndValidateTaskPackage(
  input: GenerateTaskInput,
): Promise<GeneratedTaskResult> {
  const stages: PipelineStageLog[] = [];
  const ai = getGeminiClient();

  // Stage 1: Repository Analysis
  const t0 = performance.now();
  const entryFile = input.repo.sourceFiles.find((f) => f.path === input.repo.entryFile);
  if (!entryFile) {
    throw new Error(`Entry file ${input.repo.entryFile} missing from repository ${input.repo.slug}`);
  }
  const exportedCount = (entryFile.content.match(/export\s+(class|interface|type|function|const)/g) ?? []).length;
  stages.push({
    stage: 'Repository Snapshot Analysis',
    status: 'completed',
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
    summary: `Indexed ${input.repo.slug}@${input.repo.versionTag} (${(input.repo.fullCommitSha || input.repo.commitSha).slice(0, 7)}) · ${exportedCount} exported symbols`,
  });

  // Stage 2: Gemini Task Synthesis
  const t1 = performance.now();
  const synthesis = await generateStructuredJson(
    ai,
    buildGenerationPrompt(input),
    'You are a principal software evaluation engineer building deterministic, self-contained TypeScript coding benchmark tasks. Output strictly valid JSON matching the schema.',
    TASK_PACKAGE_SCHEMA,
  );

  let parsed: RawGeminiPackage;
  try {
    parsed = JSON.parse(synthesis.text) as RawGeminiPackage;
  } catch {
    throw new Error('Failed to parse structured JSON task package from Gemini output.');
  }

  stages.push({
    stage: 'Gemini Feature & Test Synthesis',
    status: 'completed',
    durationMs: Math.round((performance.now() - t1) * 10) / 10,
    summary: `Synthesized "${parsed.title}" via ${synthesis.modelUsed} with ${parsed.mutants.length} fault-injection mutants`,
  });

  // Stage 3: 5-Gate Validation (Vitest or Sandbox VM)
  const t2 = performance.now();
  let pkg = hydrateTaskPackage(parsed, input);
  let validation = await runValidationForRepo(pkg, input.repo);
  stages.push({
    stage: input.repo.testRunner === 'vitest' ? '5-Gate Vitest + Harbor Validation' : '5-Gate Sandbox Validation',
    status: validation.overallPassed ? 'completed' : 'warning',
    durationMs: Math.round((performance.now() - t2) * 10) / 10,
    summary: `${validation.gatesPassed}/${validation.totalGates} gates passed on initial pass`,
  });

  // Stage 4: Optional Single Automatic Repair Pass if any gate failed
  let repairAttempted = false;
  if (!validation.overallPassed) {
    repairAttempted = true;
    const t3 = performance.now();
    try {
      const repair = await generateStructuredJson(
        ai,
        buildRepairPrompt(input, parsed, validation),
        'You are repairing a TypeScript coding benchmark task package based on real test failure diagnostics. Return strictly valid JSON matching the schema.',
        TASK_PACKAGE_SCHEMA,
        synthesis.modelUsed,
      );
      const repairedParsed = JSON.parse(repair.text) as RawGeminiPackage;
      pkg = hydrateTaskPackage(repairedParsed, input);
      validation = await runValidationForRepo(pkg, input.repo);
      stages.push({
        stage: 'Sandbox-Guided Repair Pass',
        status: validation.overallPassed ? 'repaired' : 'warning',
        durationMs: Math.round((performance.now() - t3) * 10) / 10,
        summary: `${validation.gatesPassed}/${validation.totalGates} gates passed after automated repair (${repair.modelUsed})`,
      });
    } catch {
      stages.push({
        stage: 'Sandbox-Guided Repair Pass',
        status: 'warning',
        durationMs: Math.round((performance.now() - t3) * 10) / 10,
        summary: 'Repair pass did not complete; kept initial diagnostic report',
      });
    }
  }

  pkg.lastValidation = validation;

  return {
    taskPackage: pkg,
    validation,
    stages,
    repairAttempted,
  };
}

const ZOD_AXIS_TARGETS: Array<{
  axis: VariationAxis;
  entryFile: string;
  testFile: string;
  directive: string;
}> = [
  {
    axis: 'Eligibility & Thresholds',
    entryFile: 'packages/zod/src/v4/classic/coerce.ts',
    testFile: 'packages/zod/src/v4/classic/tests/coerce.test.ts',
    directive:
      'Add strict bounded numeric/string coercion helpers or clamping thresholds (e.g. coerce.finiteNumber or trimmed non-empty string eligibility options) preserving existing coerce.* exports.',
  },
  {
    axis: 'Conflict Resolution & Precedence',
    entryFile: 'packages/zod/src/v4/classic/from-json-schema.ts',
    testFile: 'packages/zod/src/v4/classic/tests/from-json-schema.test.ts',
    directive:
      'Add explicit precedence and conflict resolution for overlapping JSON Schema constraints (e.g. $defs override precedence or strict unknown-keyword policy modes in FromJSONSchemaParams).',
  },
  {
    axis: 'Stateful Lifecycle Transitions',
    entryFile: 'packages/zod/src/v4/classic/iso.ts',
    testFile: 'packages/zod/src/v4/classic/tests/datetime.test.ts',
    directive:
      'Add ISO temporal range/precision or normalized lifecycle window constraints (e.g. iso.datetime precision bounds or chronological window validation) preserving all existing iso helpers.',
  },
  {
    axis: 'Quota & Burst Invariants',
    entryFile: 'packages/zod/src/v4/classic/parse.ts',
    testFile: 'packages/zod/src/v4/classic/tests/error.test.ts',
    directive:
      'Add bounded parse telemetry / issue-budget cap options (e.g. maxIssues truncation invariant or strict depth/budget guard in parse helpers) while preserving all existing parse/safeParse signatures.',
  },
  {
    axis: 'Boundary & Rollback Semantics',
    entryFile: 'packages/zod/src/v4/core/to-json-schema.ts',
    testFile: 'packages/zod/src/v4/classic/tests/to-json-schema.test.ts',
    directive:
      'Add cycle-depth boundary guard or deterministic fallback policy options during JSON Schema serialization without breaking existing toJSONSchema outputs.',
  },
];

export async function generateFiveTaskHarborSuite(
  baseRepo: RepositorySnapshot,
  existingTitles: string[] = [],
  startIndex = 1,
): Promise<{
  results: GeneratedTaskResult[];
  harborDirs: string[];
}> {
  const results: GeneratedTaskResult[] = [];
  const harborDirs: string[] = [];
  const accumulatedTitles = [...existingTitles];

  for (let i = 0; i < VARIATION_AXES.length; i++) {
    const axis = VARIATION_AXES[i];
    const nextId = `PKG-${String(startIndex + i).padStart(3, '0')}`;
    const zodSpec =
      baseRepo.slug === 'colinhacks/zod'
        ? ZOD_AXIS_TARGETS.find((z) => z.axis === axis)
        : undefined;

    let taskRepo = baseRepo;
    if (zodSpec && baseRepo.sourceFiles.some((f) => f.path === zodSpec.entryFile)) {
      const matchedTest =
        baseRepo.availableTestFiles?.find((t) => t.path === zodSpec.testFile) ??
        baseRepo.regressionTestFile;
      taskRepo = {
        ...baseRepo,
        entryFile: zodSpec.entryFile,
        regressionTestFile: matchedTest,
      };
    }

    const generated = await generateAndValidateTaskPackage({
      repo: taskRepo,
      variationAxis: axis,
      difficulty: i % 2 === 0 ? 'Standard' : 'Advanced',
      customDirective: zodSpec?.directive,
      existingTitles: accumulatedTitles,
      nextId,
    });

    const exported = await writeHarborPackageToDisk(generated.taskPackage, taskRepo);
    results.push(generated);
    harborDirs.push(exported.outputDir);
    accumulatedTitles.push(generated.taskPackage.title);
  }

  return { results, harborDirs };
}
