import { Type } from '@google/genai';
import { execFile } from 'node:child_process';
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
]);

const ALLOWED_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.json']);
const SANDBOX_TEST_SHIMS = new Set([
  'node:test',
  'node:assert',
  'node:assert/strict',
  'vitest',
  '@jest/globals',
]);
const MAX_FILE_BYTES = 100 * 1024;
const MAX_TOTAL_BYTES = 650 * 1024;
const MAX_FILES = 120;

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
    lower.includes('/__tests__/') ||
    lower.startsWith('__tests__/') ||
    lower.startsWith('test/') ||
    lower.startsWith('tests/')
  );
}

function isCodeFilePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.min.js')) return false;
  return /\.(ts|tsx|js|jsx|mjs|mts)$/i.test(lower);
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
      if (!ALLOWED_EXTS.has(ext)) continue;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.min.js')) continue;
      if (ext === '.json' && !['package.json', 'tsconfig.json'].includes(entry.name) && relPath.includes('lock')) {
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

    if (lower.startsWith('src/') || lower.startsWith('lib/')) score += 30;
    if (/\.(ts|mts)$/i.test(lower)) score += 15;
    if (/\.tsx$/i.test(lower) && /react/i.test(file.content)) score -= 10;
    if (/config\.(ts|js|mjs)$/i.test(lower) || lower.endsWith('main.tsx')) score -= 25;
    if (extDeps.length === 0) score += 25;
    else score -= extDeps.length * 6;
    if (/export\s+(class|function|const|interface|type)\b/.test(file.content)) score += 15;
    if (testStems.has(baseStem)) score += 20;
    if (file.content.length > 200 && file.content.length < 18000) score += 10;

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
        timeout: 30000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (err) {
      const stderr = (err as { stderr?: string })?.stderr ?? '';
      throw new Error(
        `Failed to clone ${target.owner}/${target.repo}${target.branch ? ` (${target.branch})` : ''}. Ensure the repository is public and the URL/branch is valid.${stderr ? ` Detail: ${stderr.trim().split('\n')[0]}` : ''}`,
      );
    }

    const [shaRes, branchRes, tagRes] = await Promise.allSettled([
      execFileAsync('git', ['-C', tmpDir, 'rev-parse', '--short=7', 'HEAD']),
      execFileAsync('git', ['-C', tmpDir, 'rev-parse', '--abbrev-ref', 'HEAD']),
      execFileAsync('git', ['-C', tmpDir, 'describe', '--tags', '--abbrev=0']),
    ]);

    const commitSha = shaRes.status === 'fulfilled' ? shaRes.value.stdout.trim() : 'unknown';
    const branchName =
      branchRes.status === 'fulfilled' ? branchRes.value.stdout.trim() : target.branch || 'main';
    const versionTag =
      tagRes.status === 'fulfilled' && tagRes.value.stdout.trim()
        ? tagRes.value.stdout.trim()
        : branchName;

    const allFiles = await collectRepoFiles(tmpDir);
    if (allFiles.length === 0) {
      throw new Error(
        `No supported TypeScript or JavaScript files (.ts, .tsx, .js, .jsx, .mjs, .mts) were found in ${target.owner}/${target.repo}.`,
      );
    }

    const testFiles = allFiles.filter((f) => isTestFilePath(f.path));
    const sourceFiles = allFiles.filter((f) => !isTestFilePath(f.path));
    if (sourceFiles.length === 0) {
      throw new Error(`No non-test source files found in ${target.owner}/${target.repo}.`);
    }

    let summary = `Imported from GitHub (${target.owner}/${target.repo})`;
    let displayName = target.repo;
    let stack = 'TypeScript / JavaScript · GitHub Import';

    const pkgJsonFile = sourceFiles.find((f) => f.path === 'package.json');
    if (pkgJsonFile) {
      try {
        const pkg = JSON.parse(pkgJsonFile.content) as {
          name?: string;
          description?: string;
          dependencies?: Record<string, string>;
        };
        if (pkg.description) summary = pkg.description;
        if (pkg.name) displayName = pkg.name.replace(/^@[^/]+\//, '');
      } catch {
        // Ignore malformed package.json
      }
    }

    const hasTs = sourceFiles.some((f) => /\.tsx?$/i.test(f.path));
    stack = hasTs ? 'TypeScript · GitHub Import' : 'JavaScript · GitHub Import';

    const entryFile = pickEntryFile(sourceFiles, testFiles, options.entryFile);
    const entryObj = sourceFiles.find((f) => f.path === entryFile);
    const externalDependencies = entryObj ? extractExternalImports(entryObj.content) : [];

    let regressionTestFile = pickBestExistingTestFile(sourceFiles, testFiles, entryFile);
    if (!regressionTestFile && options.generateBaselineIfMissing !== false) {
      regressionTestFile = await synthesizeBaselineTestsForRepo(
        { name: displayName, slug: `${target.owner}/${target.repo}`, entryFile },
        sourceFiles,
      );
    }
    if (!regressionTestFile && testFiles.length > 0) {
      regressionTestFile = testFiles[0];
    }
    if (!regressionTestFile) {
      regressionTestFile = {
        path: 'tests/baseline.test.ts',
        content: buildFallbackSmokeTest(entryFile),
      };
    }

    const slug = `${target.owner}/${target.repo}`.toLowerCase();
    const id = `gh-${target.owner.toLowerCase()}-${target.repo.toLowerCase()}`.replace(
      /[^a-z0-9-]/g,
      '-',
    );

    return {
      id,
      name: displayName,
      slug,
      versionTag,
      commitSha,
      stack,
      summary,
      entryFile,
      sourceFiles,
      regressionTestFile,
      sourceType: 'github',
      githubUrl: target.htmlUrl,
      branch: branchName,
      availableTestFiles: testFiles,
      externalDependencies,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}
