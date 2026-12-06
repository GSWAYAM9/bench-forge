import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { HarborPackageFiles, RepositorySnapshot, TaskPackage } from '../lib/types.ts';
import { computeLineDiff } from '../lib/variationAnalyzer.ts';
import { createGitUnifiedPatch, getFeatureTestRelativePath } from './vitestRunner.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HARBOR_OUTPUT_ROOT = path.resolve(__dirname, '../../evidence/harbor-tasks');

function tomlEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, ' ');
}

function buildFallbackUnifiedPatch(filePath: string, original: string, updated: string): string {
  const diff = computeLineDiff(original, updated);
  const oldLines = original.split('\n').length;
  const newLines = updated.split('\n').length;
  const body = diff
    .map((line) => {
      if (line.type === 'added') return `+${line.text}`;
      if (line.type === 'removed') return `-${line.text}`;
      return ` ${line.text}`;
    })
    .join('\n');
  return [
    `diff --git a/${filePath} b/${filePath}`,
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -1,${oldLines} +1,${newLines} @@`,
    body,
    '',
  ].join('\n');
}

function extractTestNamesFromSource(code: string): string[] {
  const names: string[] = [];
  const regex = /\b(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    names.push(match[2]);
  }
  return names;
}

export function slugifyTaskId(pkg: TaskPackage): string {
  const cleanTitle = pkg.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${pkg.id.toLowerCase()}-${cleanTitle || 'task'}`;
}

function buildInstructionMd(pkg: TaskPackage, repo: RepositorySnapshot): string {
  const fullSha = repo.fullCommitSha || pkg.baseCommitSha;
  return [
    `# ${pkg.title}`,
    '',
    `- **Repository:** \`${repo.slug}\` (${pkg.baseVersionTag})`,
    `- **Base Commit:** \`${fullSha}\``,
    `- **Target Module:** \`${pkg.targetFile}\``,
    `- **Behavioral Axis:** ${pkg.variationAxis}`,
    '',
    '## Problem Statement',
    '',
    pkg.requirements.overview,
    '',
    '## Functional Requirements',
    '',
    ...pkg.requirements.functionalRules.map((rule) => `- ${rule}`),
    '',
    '## Edge Cases & Invariants',
    '',
    ...pkg.requirements.edgeCases.map((edge) => `- ${edge}`),
    '',
    '## Acceptance Criteria',
    '',
    ...pkg.requirements.acceptanceCriteria.map((ac) => `- ${ac}`),
    '',
    '## Out of Scope',
    '',
    ...pkg.requirements.outOfScope.map((item) => `- ${item}`),
    '',
  ].join('\n');
}

function buildDockerfile(repo: RepositorySnapshot): string {
  const fullSha = repo.fullCommitSha || repo.commitSha;
  const cloneUrl = repo.githubUrl ? `${repo.githubUrl}.git` : `https://github.com/${repo.slug}.git`;

  if (repo.slug === 'colinhacks/zod' || repo.testRunner === 'vitest') {
    return [
      'FROM node:22-bookworm',
      '',
      'RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates jq && rm -rf /var/lib/apt/lists/*',
      'RUN corepack enable && corepack prepare pnpm@10.12.1 --activate',
      '',
      'WORKDIR /app',
      `RUN git clone ${cloneUrl} /app && git checkout ${fullSha}`,
      'RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm build',
      '',
      'ENV CI=true',
      '',
    ].join('\n');
  }

  if (repo.slug === 'pallets/click' || repo.testRunner === 'pytest') {
    return [
      'FROM python:3.12-slim',
      '',
      'RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*',
      'WORKDIR /app',
      `RUN git clone ${cloneUrl} /app && git checkout ${fullSha}`,
      'RUN pip install --no-cache-dir -e . pytest',
      '',
    ].join('\n');
  }

  if (repo.slug === 'open-source-parsers/jsoncpp' || repo.testRunner === 'ctest') {
    return [
      'FROM gcc:13',
      '',
      'RUN apt-get update && apt-get install -y --no-install-recommends git cmake && rm -rf /var/lib/apt/lists/*',
      'WORKDIR /app',
      `RUN git clone ${cloneUrl} /app && git checkout ${fullSha}`,
      'RUN cmake -B build && cmake --build build',
      '',
    ].join('\n');
  }

  return [
    'FROM node:22-slim',
    '',
    'RUN apt-get update && apt-get install -y --no-install-recommends git && rm -rf /var/lib/apt/lists/*',
    'WORKDIR /app',
    'RUN npm install -g tsx',
    '',
  ].join('\n');
}

function buildTestSh(pkg: TaskPackage, repo: RepositorySnapshot): string {
  const featureTargetPath = getFeatureTestRelativePath(pkg.targetFile);
  const regressionPath = repo.regressionTestFile.path;

  if (repo.testRunner === 'vitest' || repo.slug === 'colinhacks/zod') {
    return `#!/usr/bin/env bash
set -uo pipefail

mkdir -p /logs/verifier
cd /app

cp /tests/feature.test.ts "${featureTargetPath}"

cleanup() {
  rm -f "${featureTargetPath}"
}
trap cleanup EXIT

# 1. Existing regression suite (pass_to_pass)
if ! pnpm exec vitest run "${regressionPath}" --no-color > /logs/verifier/regression.log 2>&1; then
  echo "0.0" > /logs/verifier/reward.txt
  exit 0
fi

# 2. New feature suite (fail_to_pass)
pnpm exec vitest run "${featureTargetPath}" --reporter=json --outputFile=/logs/verifier/feature-results.json --no-color > /logs/verifier/feature.log 2>&1 || true

node -e '
const fs = require("node:fs");
let reward = 0.0;
try {
  const data = JSON.parse(fs.readFileSync("/logs/verifier/feature-results.json", "utf8"));
  const total = Number(data.numTotalTests || 0);
  const passed = Number(data.numPassedTests || 0);
  if (total > 0) {
    reward = passed === total ? 1.0 : Number((passed / total).toFixed(4));
  }
} catch {}
fs.writeFileSync("/logs/verifier/reward.txt", String(reward) + "\\n");
'
`;
  }

  return `#!/usr/bin/env bash
set -uo pipefail

mkdir -p /logs/verifier
cd /app
cp /tests/feature.test.ts "${featureTargetPath}"

if npx tsx --test "${regressionPath}" > /logs/verifier/regression.log 2>&1 && npx tsx --test "${featureTargetPath}" > /logs/verifier/feature.log 2>&1; then
  echo "1.0" > /logs/verifier/reward.txt
else
  echo "0.0" > /logs/verifier/reward.txt
fi
`;
}

function buildTaskToml(pkg: TaskPackage, repo: RepositorySnapshot): string {
  const fullSha = repo.fullCommitSha || pkg.baseCommitSha;
  const tags = pkg.behavioralTags.map((t) => `"${tomlEscape(t)}"`).join(', ');
  return [
    'version = "1.0"',
    '',
    '[metadata]',
    `id = "${tomlEscape(pkg.id)}"`,
    `title = "${tomlEscape(pkg.title)}"`,
    'author_name = "BenchForge Coding Task Factory"',
    `difficulty = "${tomlEscape(pkg.difficulty.toLowerCase())}"`,
    'category = "feature-development"',
    `variation_axis = "${tomlEscape(pkg.variationAxis)}"`,
    `repository = "${tomlEscape(repo.slug)}"`,
    `base_version = "${tomlEscape(pkg.baseVersionTag)}"`,
    `base_commit = "${tomlEscape(fullSha)}"`,
    `target_file = "${tomlEscape(pkg.targetFile)}"`,
    'license = "MIT"',
    `tags = [${tags}]`,
    '',
    '[verifier]',
    'timeout_sec = 300.0',
    '',
    '[agent]',
    'timeout_sec = 600.0',
    '',
    '[environment]',
    'workdir = "/app"',
    'cpus = 2',
    'memory_mb = 4096',
    'storage_mb = 8192',
    '',
  ].join('\n');
}

export async function buildHarborPackageFiles(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
): Promise<HarborPackageFiles> {
  const taskSlug = slugifyTaskId(pkg);
  const originalSource =
    repo.sourceFiles.find((f) => f.path === pkg.targetFile)?.content ?? '';

  let unifiedPatch = '';
  if (repo.localPath) {
    try {
      unifiedPatch = await createGitUnifiedPatch(
        repo.localPath,
        pkg.targetFile,
        pkg.referenceImplementation,
      );
    } catch {
      unifiedPatch = '';
    }
  }
  if (!unifiedPatch.trim()) {
    unifiedPatch = buildFallbackUnifiedPatch(
      pkg.targetFile,
      originalSource,
      pkg.referenceImplementation,
    );
  }

  const solveSh = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'cd /app',
    '',
    "git apply - <<'BENCHFORGE_PATCH_EOF'",
    unifiedPatch.trimEnd(),
    'BENCHFORGE_PATCH_EOF',
    '',
  ].join('\n');

  const featureTestNames =
    pkg.lastValidation?.referenceFeatureSuite.cases.map((c) => c.name) ??
    extractTestNamesFromSource(pkg.featureTests);

  const regressionTestNames =
    pkg.lastValidation?.baselineRegressionSuite.cases.map((c) => c.name) ??
    extractTestNamesFromSource(repo.regressionTestFile.content);

  const failToPassJson = `${JSON.stringify(
    {
      testFile: getFeatureTestRelativePath(pkg.targetFile),
      tests: featureTestNames,
    },
    null,
    2,
  )}\n`;

  const passToPassJson = `${JSON.stringify(
    {
      testFile: repo.regressionTestFile.path,
      tests: regressionTestNames,
    },
    null,
    2,
  )}\n`;

  return {
    taskDir: taskSlug,
    instructionMd: buildInstructionMd(pkg, repo),
    solveSh,
    testSh: buildTestSh(pkg, repo),
    failToPassJson,
    passToPassJson,
    featureTestPath: 'tests/feature.test.ts',
    featureTestCode: pkg.featureTests,
    dockerfile: buildDockerfile(repo),
    taskToml: buildTaskToml(pkg, repo),
  };
}

export async function writeHarborPackageToDisk(
  pkg: TaskPackage,
  repo: RepositorySnapshot,
  baseDir: string = HARBOR_OUTPUT_ROOT,
): Promise<{ outputDir: string; files: HarborPackageFiles }> {
  const files = await buildHarborPackageFiles(pkg, repo);
  const outputDir = path.join(baseDir, files.taskDir);

  await Promise.all([
    mkdir(path.join(outputDir, 'solution'), { recursive: true }),
    mkdir(path.join(outputDir, 'tests'), { recursive: true }),
    mkdir(path.join(outputDir, 'environment'), { recursive: true }),
  ]);

  await Promise.all([
    writeFile(path.join(outputDir, 'instruction.md'), files.instructionMd, 'utf8'),
    writeFile(path.join(outputDir, 'task.toml'), files.taskToml, 'utf8'),
    writeFile(path.join(outputDir, 'solution', 'solve.sh'), files.solveSh, 'utf8'),
    writeFile(path.join(outputDir, 'tests', 'test.sh'), files.testSh, 'utf8'),
    writeFile(path.join(outputDir, 'tests', 'fail_to_pass.json'), files.failToPassJson, 'utf8'),
    writeFile(path.join(outputDir, 'tests', 'pass_to_pass.json'), files.passToPassJson, 'utf8'),
    writeFile(path.join(outputDir, 'tests', 'feature.test.ts'), files.featureTestCode, 'utf8'),
    writeFile(path.join(outputDir, 'environment', 'Dockerfile'), files.dockerfile, 'utf8'),
  ]);

  return { outputDir, files };
}
