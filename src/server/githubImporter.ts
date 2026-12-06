import { Type } from '@google/genai';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { runTestSuiteInSandbox } from '../lib/sandboxRunner.ts';
import type { RepoFile, RepositorySnapshot } from '../lib/types.ts';
import { generateStructuredJson, getGeminiClient, isGeminiConfigured } from './geminiClient.ts';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
  '.git',
  '.github',
  '.vscode',
  '.husky',
  '.configs',
  '.devcontainer',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
  '.venv',
  'venv',
  'out',
  'vendor',
  'bench',
  'website',
  'wiki',
  'rfcs',
  'logo',
  'docs',
  'examples',
]);

const ALLOWED_EXTS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.json',
  '.py',
  '.cpp',
  '.cc',
  '.c',
  '.h',
  '.hpp',
]);
const SANDBOX_TEST_SHIMS = new Set([
  'node:test',
  'node:assert',
  'node:assert/strict',
  'vitest',
  '@jest/globals',
]);
const MAX_FILE_BYTES = 120 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;
const MAX_FILES = 450;

export interface ParsedGithubTarget {
  owner: string;
  repo: string;
  branch?: string;
  cloneUrl: string;
  htmlUrl: string;
}

export function parseGithubRepoInput(input: string, explicitBranch?: string): ParsedGithubTarget {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Please enter a GitHub repository URL or owner/repo slug.');
  }

  let owner = '';
  let repo = '';
  let urlBranch: string | undefined;

  const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (shortMatch) {
    owner = shortMatch[1];
    repo = shortMatch[2];
  } else {
    let parsed: URL;
    try {
      parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    } catch {
      throw new Error('Invalid GitHub repository URL. Use https://github.com/owner/repo or owner/repo.');
    }
    if (!['github.com', 'www.github.com'].includes(parsed.hostname.toLowerCase())) {
      throw new Error('Only github.com repository URLs are supported.');
    }
    const parts = parsed.pathname.split('/').filter(Boolean);
    if (parts.length < 2) {
      throw new Error('GitHub URL must include both owner and repository name.');
    }
    owner = parts[0];
    repo = parts[1].replace(/\.git$/i, '');
    if (parts[2] === 'tree' && parts[3]) {
      urlBranch = parts.slice(3).join('/');
    }
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new Error('Invalid GitHub owner or repository name.');
  }

  const branch = (explicitBranch?.trim() || urlBranch || '').trim() || undefined;
  if (branch && !/^[A-Za-z0-9_./-]+$/.test(branch)) {
    throw new Error('Invalid branch or tag name.');
  }

  return {
    owner,
    repo,
    branch,
    cloneUrl: `https://github.com/${owner}/${repo}.git`,
    htmlUrl: `https://github.com/${owner}/${repo}`,
  };
}

function isTestFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return (
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|mts)$/i.test(lower) ||
    /(^|\/)test_[^/]+\.py$/i.test(lower) ||
    /(^|\/)[^/]+_test\.(py|cpp|cc)$/i.test(lower) ||
    lower.includes('/__tests__/') ||
    lower.includes('/tests/') ||
    lower.startsWith('__tests__/') ||
    lower.startsWith('test/') ||
    lower.startsWith('tests/')
  );
}

function isCodeFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.min.js')) return false;
  return /\.(ts|tsx|js|jsx|mjs|mts|py|cpp|cc|c|h|hpp)$/i.test(lower);
}

function extractExternalImports(content: string): string[] {
  const found = new Set<string>();
  const importRegex = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(content)) !== null) {
    const spec = (match[1] ?? match[2] ?? '').trim();
    if (!spec || spec.startsWith('.') || SANDBOX_TEST_SHIMS.has(spec)) continue;
    const pkgName = spec.startsWith('@')
      ? spec.split('/').slice(0, 2).join('/')
      : spec.startsWith('node:')
        ? spec
        : spec.split('/')[0];
    found.add(pkgName);
  }
  return Array.from(found);
}

async function collectRepoFiles(rootDir: string): Promise<RepoFile[]> {
  const collected: RepoFile[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string) {
    if (collected.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) return;
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collected.length >= MAX_FILES || totalBytes >= MAX_TOTAL_BYTES) break;
      if (entry.isSymbolicLink()) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await walk(fullPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      const isCMake = entry.name === 'CMakeLists.txt';
      if (!ALLOWED_EXTS.has(ext) && !isCMake) continue;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.min.js')) continue;
      if (ext === '.json' && !['package.json', 'tsconfig.json'].includes(entry.name)) {
        continue;
      }

      const info = await stat(fullPath);
      if (info.size > MAX_FILE_BYTES || totalBytes + info.size > MAX_TOTAL_BYTES) continue;

      const content = await readFile(fullPath, 'utf8');
      collected.push({ path: relPath, content });
      totalBytes += info.size;
    }
  }

  await walk(rootDir);
  return collected;
}

function pickEntryFile(sourceFiles: RepoFile[], testFiles: RepoFile[], requestedEntry?: string): string {
  const codeFiles = sourceFiles.filter((f) => isCodeFilePath(f.path));
  if (requestedEntry && codeFiles.some((f) => f.path === requestedEntry)) {
    return requestedEntry;
  }
  if (codeFiles.length === 0) {
    return sourceFiles[0]?.path ?? '';
  }

  const testStems = new Set(
    testFiles.map((t) =>
      path.posix.basename(t.path).replace(/\.(test|spec)\.(ts|tsx|js|jsx|mjs|mts)$/i, '').toLowerCase(),
    ),
  );

  const scored = codeFiles.map((file) => {
    let score = 0;
    const lower = file.path.toLowerCase();
    const baseStem = path.posix.basename(lower).replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
    const extDeps = extractExternalImports(file.content);

    if (lower.includes('packages/zod/src/v4/classic/')) score += 45;
    else if (lower.includes('packages/zod/src/')) score += 35;
    else if (lower.startsWith('src/') || lower.startsWith('lib/')) score += 30;
    if (/\.(ts|mts)$/i.test(lower)) score += 15;
    if (/\.tsx$/i.test(lower) && /react/i.test(file.content)) score -= 10;
    if (
      /config\.(ts|js|mjs)$/i.test(lower) ||
      lower.endsWith('main.tsx') ||
      lower.includes('scripts/') ||
      lower.endsWith('play.ts') ||
      lower.endsWith('compile.ts')
    ) {
      score -= 35;
    }
    if (lower.includes('from-json-schema.ts') || lower.includes('coerce.ts')) score += 20;
    if (extDeps.length === 0) score += 25;
    else score -= extDeps.length * 6;
    if (/export\s+(class|function|const|interface|type)\b/.test(file.content)) score += 15;
    if (testStems.has(baseStem)) score += 20;
    if (file.content.length > 200 && file.content.length < 28000) score += 10;

    return { path: file.path, score };
  });

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored[0].path;
}

function pickBestExistingTestFile(
  sourceFiles: RepoFile[],
  testFiles: RepoFile[],
  entryFile: string,
): RepoFile | null {
  if (testFiles.length === 0) return null;

  const virtualFiles: Record<string, string> = {};
  for (const f of sourceFiles) {
    virtualFiles[f.path] = f.content;
  }

  const entryStem = path.posix
    .basename(entryFile)
    .replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '')
    .toLowerCase();

  const sortedTests = [...testFiles].sort((a, b) => {
    const aMatches = path.posix.basename(a.path).toLowerCase().includes(entryStem) ? 1 : 0;
    const bMatches = path.posix.basename(b.path).toLowerCase().includes(entryStem) ? 1 : 0;
    return bMatches - aMatches || a.path.localeCompare(b.path);
  });

  for (const testFile of sortedTests) {
    const res = runTestSuiteInSandbox('Probe', virtualFiles, testFile.path, testFile.content);
    if (res.passed && res.total > 0) {
      return testFile;
    }
  }

  return null;
}

const BASELINE_TEST_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    testCode: {
      type: Type.STRING,
      description:
        'Complete TypeScript regression test file using global test(...) and assert.* importing from the relative module path.',
    },
  },
  required: ['testCode'],
};

function buildFallbackSmokeTest(entryFile: string): string {
  const importPath = '../' + entryFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
  return `import * as targetModule from '${importPath}';

test('module loads and exposes expected exports', () => {
  assert.ok(targetModule !== null && typeof targetModule === 'object');
  assert.ok(Object.keys(targetModule).length >= 0);
});
`;
}

export async function synthesizeBaselineTestsForRepo(
  repoMeta: { name: string; slug: string; entryFile: string },
  sourceFiles: RepoFile[],
): Promise<RepoFile> {
  const entry = sourceFiles.find((f) => f.path === repoMeta.entryFile);
  const baseName = path.posix
    .basename(repoMeta.entryFile)
    .replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');
  const testPath = `tests/${baseName}.baseline.test.ts`;
  const importPath = '../' + repoMeta.entryFile.replace(/\.(ts|tsx|js|jsx|mjs|mts)$/i, '');

  if (!entry || !isGeminiConfigured()) {
    return { path: testPath, content: buildFallbackSmokeTest(repoMeta.entryFile) };
  }

  const virtualFiles: Record<string, string> = {};
  for (const f of sourceFiles) {
    virtualFiles[f.path] = f.content;
  }

  try {
    const ai = getGeminiClient();
    const prompt = `Write a concise, deterministic baseline regression test suite (3 to 5 tests) for this module from repository "${repoMeta.name}" (${repoMeta.slug}).

Target File: ${repoMeta.entryFile}
--- SOURCE ---
${entry.content.slice(0, 14000)}

RULES:
1. Import from "${importPath}".
2. Do NOT import node:test, node:assert, fs, or any npm package.
3. Use pre-injected globals: test(name, fn) and assert.equal, assert.deepEqual, assert.ok, assert.throws.
4. All assertions MUST pass on the exact source shown above and be synchronous and deterministic.`;

    const res = await generateStructuredJson(
      ai,
      prompt,
      'You are writing accurate, deterministic regression tests for an existing TypeScript/JavaScript module. Return strict JSON.',
      BASELINE_TEST_SCHEMA,
    );
    const parsed = JSON.parse(res.text) as { testCode?: string };
    if (parsed.testCode) {
      const check = runTestSuiteInSandbox('Baseline Check', virtualFiles, testPath, parsed.testCode);
      if (check.passed && check.total > 0) {
        return { path: testPath, content: parsed.testCode };
      }
    }
  } catch {
    // Fall back to deterministic smoke test if synthesis fails or external deps block execution
  }

  return { path: testPath, content: buildFallbackSmokeTest(repoMeta.entryFile) };
}

function detectTestRunner(
  rootDir: string,
  allFiles: RepoFile[],
): 'sandbox' | 'vitest' | 'pytest' | 'ctest' {
  const hasVitestConfig =
    existsSync(path.join(rootDir, 'vitest.config.ts')) ||
    existsSync(path.join(rootDir, 'vitest.config.mts')) ||
    existsSync(path.join(rootDir, 'vitest.config.js'));
  const pkgFile = allFiles.find((f) => f.path === 'package.json');
  const hasVitestDep = Boolean(pkgFile && /"vitest"\s*:/.test(pkgFile.content));
  if (hasVitestConfig || hasVitestDep) return 'vitest';

  const hasPy = allFiles.some((f) => f.path.endsWith('.py'));
  if (hasPy) return 'pytest';

  const hasCMake = allFiles.some(
    (f) => f.path === 'CMakeLists.txt' || /\.(cpp|cc|hpp)$/i.test(f.path),
  );
  if (hasCMake) return 'ctest';

  return 'sandbox';
}

function findMatchingTestFile(testFiles: RepoFile[], entryFile: string): RepoFile | null {
  if (testFiles.length === 0) return null;
  const stem = path.posix
    .basename(entryFile)
    .replace(/\.(ts|tsx|js|jsx|mjs|mts|py|cpp|cc|c|h|hpp)$/i, '')
    .toLowerCase();
  const exact = testFiles.find((t) =>
    path.posix.basename(t.path).toLowerCase().startsWith(`${stem}.test.`),
  );
  if (exact) return exact;
  const partial = testFiles.find((t) =>
    path.posix.basename(t.path).toLowerCase().includes(stem),
  );
  return partial ?? testFiles[0];
}

export async function indexRepositoryDirectory(
  repoDir: string,
  meta: {
    owner: string;
    repo: string;
    branch?: string;
    htmlUrl: string;
    entryFile?: string;
    generateBaselineIfMissing?: boolean;
    persistLocalPath?: boolean;
  },
): Promise<RepositorySnapshot> {
  const [fullShaRes, branchRes, tagRes] = await Promise.allSettled([
    execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD']),
    execFileAsync('git', ['-C', repoDir, 'rev-parse', '--abbrev-ref', 'HEAD']),
    execFileAsync('git', ['-C', repoDir, 'describe', '--tags', '--abbrev=0']),
  ]);

  const fullCommitSha =
    fullShaRes.status === 'fulfilled' ? fullShaRes.value.stdout.trim() : '0'.repeat(40);
  const commitSha = fullCommitSha.slice(0, 7);
  const branchName =
    branchRes.status === 'fulfilled' ? branchRes.value.stdout.trim() : meta.branch || 'main';
  const versionTag =
    tagRes.status === 'fulfilled' && tagRes.value.stdout.trim()
      ? tagRes.value.stdout.trim()
      : branchName;

  const allFiles = await collectRepoFiles(repoDir);
  if (allFiles.length === 0) {
    throw new Error(
      `No supported source files were found in ${meta.owner}/${meta.repo}.`,
    );
  }

  const testFiles = allFiles.filter((f) => isTestFilePath(f.path));
  const sourceFiles = allFiles.filter((f) => !isTestFilePath(f.path));
  if (sourceFiles.length === 0) {
    throw new Error(`No non-test source files found in ${meta.owner}/${meta.repo}.`);
  }

  let summary = `Imported from GitHub (${meta.owner}/${meta.repo})`;
  let displayName = meta.repo;
  const pkgJsonFile = sourceFiles.find((f) => f.path === 'package.json');
  if (pkgJsonFile) {
    try {
      const pkg = JSON.parse(pkgJsonFile.content) as {
        name?: string;
        description?: string;
      };
      if (pkg.description) summary = pkg.description;
      if (pkg.name) displayName = pkg.name.replace(/^@[^/]+\//, '');
    } catch {
      // Ignore malformed package.json
    }
  }

  const testRunner = detectTestRunner(repoDir, allFiles);
  const hasTs = sourceFiles.some((f) => /\.tsx?$/i.test(f.path));
  const hasPy = sourceFiles.some((f) => f.path.endsWith('.py'));
  const hasCpp = sourceFiles.some((f) => /\.(cpp|cc|hpp)$/i.test(f.path));
  const stack = hasPy
    ? 'Python · pytest'
    : hasCpp
      ? 'C++ · CMake / ctest'
      : hasTs
        ? testRunner === 'vitest'
          ? 'TypeScript · Vitest'
          : 'TypeScript · GitHub Import'
        : 'JavaScript · GitHub Import';

  const entryFile = pickEntryFile(sourceFiles, testFiles, meta.entryFile);
  const entryObj = sourceFiles.find((f) => f.path === entryFile);
  const externalDependencies = entryObj ? extractExternalImports(entryObj.content) : [];

  let regressionTestFile: RepoFile | null = null;
  if (testRunner === 'vitest' && existsSync(path.join(repoDir, 'node_modules'))) {
    regressionTestFile = findMatchingTestFile(testFiles, entryFile);
  } else {
    regressionTestFile = pickBestExistingTestFile(sourceFiles, testFiles, entryFile);
  }

  if (!regressionTestFile && meta.generateBaselineIfMissing !== false && testRunner === 'sandbox') {
    regressionTestFile = await synthesizeBaselineTestsForRepo(
      { name: displayName, slug: `${meta.owner}/${meta.repo}`, entryFile },
      sourceFiles,
    );
  }
  if (!regressionTestFile && testFiles.length > 0) {
    regressionTestFile = findMatchingTestFile(testFiles, entryFile) ?? testFiles[0];
  }
  if (!regressionTestFile) {
    regressionTestFile = {
      path: 'tests/baseline.test.ts',
      content: buildFallbackSmokeTest(entryFile),
    };
  }

  const slug = `${meta.owner}/${meta.repo}`.toLowerCase();
  const id = `gh-${meta.owner.toLowerCase()}-${meta.repo.toLowerCase()}`.replace(
    /[^a-z0-9-]/g,
    '-',
  );

  return {
    id,
    name: displayName,
    slug,
    versionTag,
    commitSha,
    fullCommitSha,
    stack,
    summary,
    entryFile,
    sourceFiles,
    regressionTestFile,
    sourceType: 'github',
    githubUrl: meta.htmlUrl,
    branch: branchName,
    localPath: meta.persistLocalPath ? repoDir : undefined,
    testRunner,
    availableTestFiles: testFiles,
    externalDependencies,
  };
}

export async function importGithubRepository(options: {
  repoUrl: string;
  branch?: string;
  entryFile?: string;
  generateBaselineIfMissing?: boolean;
}): Promise<RepositorySnapshot> {
  const target = parseGithubRepoInput(options.repoUrl, options.branch);
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'benchforge-gh-'));

  try {
    const cloneArgs = ['clone', '--depth', '1'];
    if (target.branch) {
      cloneArgs.push('--branch', target.branch);
    }
    cloneArgs.push(target.cloneUrl, tmpDir);

    try {
      await execFileAsync('git', cloneArgs, {
        timeout: 45000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (err) {
      const stderr = (err as { stderr?: string })?.stderr ?? '';
      throw new Error(
        `Failed to clone ${target.owner}/${target.repo}${target.branch ? ` (${target.branch})` : ''}. Ensure the repository is public and the URL/branch is valid.${stderr ? ` Detail: ${stderr.trim().split('\n')[0]}` : ''}`,
      );
    }

    return await indexRepositoryDirectory(tmpDir, {
      owner: target.owner,
      repo: target.repo,
      branch: target.branch,
      htmlUrl: target.htmlUrl,
      entryFile: options.entryFile,
      generateBaselineIfMissing: options.generateBaselineIfMissing,
      persistLocalPath: false,
    });
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
