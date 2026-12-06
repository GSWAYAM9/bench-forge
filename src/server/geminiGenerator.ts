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
import { generateStructuredJson, getGeminiClient } from './geminiClient.ts';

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

function buildGenerationPrompt(input: GenerateTaskInput): string {
  const entrySource = input.repo.sourceFiles.find((f) => f.path === input.repo.entryFile)?.content ?? '';
  const entryImportPath =
    '../' + input.repo.entryFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
  const existingNote =
    input.existingTitles && input.existingTitles.length > 0
      ? `Avoid duplicating or merely renaming these existing tasks:\n- ${input.existingTitles.join('\n- ')}`
      : '';
  const supportingContext = buildSupportingContext(input.repo);

  return `You are designing a realistic, self-contained coding evaluation task package for an AI coding benchmark.

Target Repository: ${input.repo.name} (${input.repo.slug}@${input.repo.versionTag}, commit ${input.repo.commitSha})
Entry File: ${input.repo.entryFile}
Required Behavioral Variation Axis: ${input.variationAxis}
Difficulty Level: ${input.difficulty}
${input.customDirective ? `Additional Focus Directive: ${input.customDirective}` : ''}
${existingNote}

--- BASE SOURCE (${input.repo.entryFile}) ---
${entrySource}
${supportingContext}
--- EXISTING REGRESSION TESTS (${input.repo.regressionTestFile.path}) ---
${input.repo.regressionTestFile.content || '// No existing regression tests supplied.'}

CRITICAL EXECUTION RULES (our server validates your output immediately in an isolated TypeScript VM):
1. Do NOT import any external npm packages or Node built-ins (no "node:test", no "node:assert", no "fs").
2. In featureTests, import the target module ONLY from "${entryImportPath}" and use the pre-injected globals:
   - test(name: string, fn: () => void)
   - assert.equal(a, b), assert.notEqual(a, b), assert.deepEqual(a, b), assert.ok(v), assert.throws(() => ...)
3. All tests must be synchronous and deterministic (no setTimeout, no Math.random, no external I/O).
4. Reference implementation MUST preserve 100% backward compatibility with the existing regression tests above.
5. Feature tests MUST FAIL on the unmodified base source (Fail-to-Pass) and PASS on your referenceImplementation.
6. Provide exactly 2 realistic behavioral mutants in "mutants". Each mutant must be a complete compilable TypeScript file for ${input.repo.entryFile} that introduces a subtle domain logic bug (e.g. boundary/off-by-one, wrong precedence, state leakage, non-atomic mutation) that causes at least one feature test to FAIL.
7. Design meaningful behavioral rules aligned with "${input.variationAxis}" rather than superficial field renaming.`;
}

function buildRepairPrompt(
  input: GenerateTaskInput,
  previous: RawGeminiPackage,
  report: ValidationReport,
): string {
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
    ...report.mutantResults
      .filter((m) => !m.killed)
      .map((m) => `Surviving Mutant [${m.label}]: feature tests failed to catch this bug!`),
  ].join('\n');

  return `Your generated task package failed automated sandbox validation. Fix ONLY what is needed so all 5 validation gates pass cleanly.

Failed Gates:
${failedGates}

Exact Sandbox Diagnostics:
${testErrors || 'Check Fail-to-Pass and Mutant Killing gates.'}

Previous Package JSON:
${JSON.stringify(previous)}

Remember:
- No imports from node:test or node:assert; use globals test(...) and assert.*.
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
    baseCommitSha: input.repo.commitSha,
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
    summary: `Indexed ${input.repo.slug}@${input.repo.versionTag} (${input.repo.commitSha}) · ${exportedCount} exported symbols`,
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

  // Stage 3: 5-Gate Sandbox Validation
  const t2 = performance.now();
  let pkg = hydrateTaskPackage(parsed, input);
  let validation = validateTaskPackage(pkg, input.repo);
  stages.push({
    stage: '5-Gate Sandbox Validation',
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
        'You are repairing a TypeScript coding benchmark task package based on real sandbox test failures. Return strictly valid JSON matching the schema.',
        TASK_PACKAGE_SCHEMA,
        synthesis.modelUsed,
      );
      const repairedParsed = JSON.parse(repair.text) as RawGeminiPackage;
      pkg = hydrateTaskPackage(repairedParsed, input);
      validation = validateTaskPackage(pkg, input.repo);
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
