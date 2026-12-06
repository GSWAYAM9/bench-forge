import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRepositoryById } from './src/lib/repositories.ts';
import { SAMPLE_TASK_PACKAGES } from './src/lib/samplePackages.ts';
import {
  evaluateCandidateCode,
  runRepoBaselineTests,
  validateTaskPackage,
  verifyProblemResolution,
} from './src/lib/sandboxRunner.ts';
import { VARIATION_AXES } from './src/lib/variationAnalyzer.ts';
import { isGeminiConfigured } from './src/server/geminiClient.ts';
import {
  generateAndValidateTaskPackage,
  generateFiveTaskHarborSuite,
} from './src/server/geminiGenerator.ts';
import {
  importGithubRepository,
  synthesizeBaselineTestsForRepo,
} from './src/server/githubImporter.ts';
import { writeHarborPackageToDisk } from './src/server/harborExporter.ts';
import { resolveRepositoryProblem } from './src/server/problemResolver.ts';
import {
  ensureDefaultStarterRepo,
  findRepositoryById,
  listAllRepositories,
  removeImportedRepository,
  setupOfficialStarterRepo,
  updateImportedRepository,
  upsertImportedRepository,
} from './src/server/repoStore.ts';
import {
  evaluateCandidateWithVitest,
  runVitestBaseline,
  validateTaskPackageWithVitest,
} from './src/server/vitestRunner.ts';
import type { TaskDifficulty, TaskPackage, VariationAxis } from './src/lib/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;

let cachedValidatedSamples: TaskPackage[] | null = null;

function getValidatedSamplePackages(): TaskPackage[] {
  if (cachedValidatedSamples) {
    return cachedValidatedSamples;
  }
  cachedValidatedSamples = SAMPLE_TASK_PACKAGES.map((pkg) => {
    const repo = getRepositoryById(pkg.repoId);
    if (!repo) return pkg;
    const report = validateTaskPackage(pkg, repo);
    return {
      ...pkg,
      lastValidation: report,
    };
  });
  return cachedValidatedSamples;
}

async function startServer() {
  await ensureDefaultStarterRepo().catch(() => {});

  const app = express();
  app.use(express.json({ limit: '8mb' }));

  app.get('/api/bootstrap', async (_req, res) => {
    try {
      await ensureDefaultStarterRepo().catch(() => {});
      const packages = getValidatedSamplePackages();
      res.json({
        repositories: listAllRepositories(),
        packages,
        geminiConfigured: isGeminiConfigured(),
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to initialize task factory state',
      });
    }
  });

  app.post('/api/repos/setup-starter', async (req, res) => {
    try {
      const { starter } = req.body as { starter?: 'zod' | 'click' | 'jsoncpp' };
      if (starter !== 'zod' && starter !== 'click' && starter !== 'jsoncpp') {
        res.status(400).json({ error: 'starter must be one of: zod, click, jsoncpp' });
        return;
      }
      const repository = await setupOfficialStarterRepo(starter);
      res.json({ repository });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to set up starter repository',
      });
    }
  });

  app.post('/api/repos/import-github', async (req, res) => {
    try {
      const { repoUrl, branch, entryFile, generateBaselineIfMissing } = req.body as {
        repoUrl?: string;
        branch?: string;
        entryFile?: string;
        generateBaselineIfMissing?: boolean;
      };
      if (!repoUrl || typeof repoUrl !== 'string') {
        res.status(400).json({ error: 'repoUrl is required' });
        return;
      }
      const imported = await importGithubRepository({
        repoUrl,
        branch: typeof branch === 'string' ? branch : undefined,
        entryFile: typeof entryFile === 'string' ? entryFile : undefined,
        generateBaselineIfMissing: generateBaselineIfMissing !== false,
      });
      upsertImportedRepository(imported);
      res.json({ repository: imported });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to import GitHub repository',
      });
    }
  });

  app.patch('/api/repos/:repoId', (req, res) => {
    try {
      const { repoId } = req.params;
      const { entryFile, regressionTestPath, updateFile } = req.body as {
        entryFile?: string;
        regressionTestPath?: string;
        updateFile?: { path: string; content: string };
      };

      const updated = updateImportedRepository(repoId, (repo) => {
        let nextSourceFiles = repo.sourceFiles;
        let nextEntryFile = repo.entryFile;
        let nextRegressionFile = repo.regressionTestFile;

        if (updateFile && typeof updateFile.path === 'string' && typeof updateFile.content === 'string') {
          const exists = nextSourceFiles.some((f) => f.path === updateFile.path);
          nextSourceFiles = exists
            ? nextSourceFiles.map((f) =>
                f.path === updateFile.path ? { ...f, content: updateFile.content } : f,
              )
            : [...nextSourceFiles, { path: updateFile.path, content: updateFile.content }];
        }

        if (entryFile && nextSourceFiles.some((f) => f.path === entryFile)) {
          nextEntryFile = entryFile;
        }

        if (regressionTestPath && repo.availableTestFiles) {
          const matchedTest = repo.availableTestFiles.find((t) => t.path === regressionTestPath);
          if (matchedTest) {
            nextRegressionFile = matchedTest;
          }
        }

        return {
          ...repo,
          entryFile: nextEntryFile,
          sourceFiles: nextSourceFiles,
          regressionTestFile: nextRegressionFile,
        };
      });

      if (!updated) {
        res.status(404).json({
          error: 'Only imported GitHub repositories can be modified.',
        });
        return;
      }
      res.json({ repository: updated });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to update repository',
      });
    }
  });

  app.post('/api/repos/:repoId/generate-baseline', async (req, res) => {
    try {
      const { repoId } = req.params;
      const existing = findRepositoryById(repoId);
      if (!existing || existing.sourceType !== 'github') {
        res.status(404).json({ error: 'Imported GitHub repository not found' });
        return;
      }
      const generatedTest = await synthesizeBaselineTestsForRepo(
        { name: existing.name, slug: existing.slug, entryFile: existing.entryFile },
        existing.sourceFiles,
      );
      const updated = updateImportedRepository(repoId, (repo) => ({
        ...repo,
        regressionTestFile: generatedTest,
      }));
      res.json({ repository: updated });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to generate baseline tests',
      });
    }
  });

  app.delete('/api/repos/:repoId', (req, res) => {
    const removed = removeImportedRepository(req.params.repoId);
    if (!removed) {
      res.status(404).json({ error: 'Imported repository not found' });
      return;
    }
    res.json({ removed: true });
  });

  app.post('/api/repos/baseline', async (req, res) => {
    try {
      const { repoId, overrideSource } = req.body as {
        repoId?: string;
        overrideSource?: string;
      };
      if (!repoId || typeof repoId !== 'string') {
        res.status(400).json({ error: 'repoId is required' });
        return;
      }
      const repo = findRepositoryById(repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${repoId}" not found` });
        return;
      }
      const override = typeof overrideSource === 'string' ? overrideSource : undefined;
      const result =
        repo.testRunner === 'vitest' && repo.localPath
          ? await runVitestBaseline(repo, override)
          : runRepoBaselineTests(repo, override);
      res.json({ result });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to execute baseline tests',
      });
    }
  });

  app.post('/api/repos/resolve-problem', async (req, res) => {
    try {
      const { repoId, targetFile, problemStatement, errorContext } = req.body as {
        repoId?: string;
        targetFile?: string;
        problemStatement?: string;
        errorContext?: string;
      };
      if (!repoId || typeof repoId !== 'string') {
        res.status(400).json({ error: 'repoId is required' });
        return;
      }
      if (!problemStatement || typeof problemStatement !== 'string' || !problemStatement.trim()) {
        res.status(400).json({ error: 'problemStatement is required' });
        return;
      }
      const repo = findRepositoryById(repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${repoId}" not found` });
        return;
      }
      const resolvedTarget =
        typeof targetFile === 'string' && repo.sourceFiles.some((f) => f.path === targetFile)
          ? targetFile
          : repo.entryFile;

      const resolution = await resolveRepositoryProblem({
        repo,
        targetFile: resolvedTarget,
        problemStatement: problemStatement.trim().slice(0, 2000),
        errorContext:
          typeof errorContext === 'string' && errorContext.trim()
            ? errorContext.trim().slice(0, 2000)
            : undefined,
      });
      res.json({ resolution });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to resolve repository problem';
      const customStatus = (err as { statusCode?: number }).statusCode;
      const status =
        typeof customStatus === 'number' && customStatus >= 400 && customStatus < 600
          ? customStatus
          : message.includes('GEMINI_API_KEY')
            ? 400
            : 500;
      res.status(status).json({ error: message });
    }
  });

  app.post('/api/repos/verify-fix', (req, res) => {
    try {
      const { repoId, targetFile, resolvedCode, verificationTests } = req.body as {
        repoId?: string;
        targetFile?: string;
        resolvedCode?: string;
        verificationTests?: string;
      };
      if (
        !repoId ||
        typeof resolvedCode !== 'string' ||
        typeof verificationTests !== 'string' ||
        !resolvedCode.trim() ||
        !verificationTests.trim()
      ) {
        res.status(400).json({
          error: 'repoId, resolvedCode, and verificationTests are required',
        });
        return;
      }
      const repo = findRepositoryById(repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${repoId}" not found` });
        return;
      }
      const resolvedTarget =
        typeof targetFile === 'string' && repo.sourceFiles.some((f) => f.path === targetFile)
          ? targetFile
          : repo.entryFile;
      const verification = verifyProblemResolution(
        repo,
        resolvedTarget,
        resolvedCode,
        verificationTests,
      );
      res.json({ verification });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Verification failed',
      });
    }
  });

  app.post('/api/pipeline/validate', async (req, res) => {
    try {
      const { taskPackage } = req.body as { taskPackage?: TaskPackage };
      if (!taskPackage || typeof taskPackage !== 'object' || !taskPackage.repoId) {
        res.status(400).json({ error: 'Valid taskPackage payload with repoId is required' });
        return;
      }
      const repo = findRepositoryById(taskPackage.repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${taskPackage.repoId}" not found` });
        return;
      }
      const report =
        repo.testRunner === 'vitest' && repo.localPath
          ? await validateTaskPackageWithVitest(taskPackage, repo)
          : validateTaskPackage(taskPackage, repo);
      res.json({ report });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Validation run failed',
      });
    }
  });

  app.post('/api/pipeline/evaluate-candidate', async (req, res) => {
    try {
      const { taskPackage, candidateCode } = req.body as {
        taskPackage?: TaskPackage;
        candidateCode?: string;
      };
      if (!taskPackage || typeof candidateCode !== 'string' || !candidateCode.trim()) {
        res.status(400).json({ error: 'taskPackage and non-empty candidateCode are required' });
        return;
      }
      const repo = findRepositoryById(taskPackage.repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${taskPackage.repoId}" not found` });
        return;
      }
      const report =
        repo.testRunner === 'vitest' && repo.localPath
          ? await evaluateCandidateWithVitest(taskPackage, repo, candidateCode)
          : evaluateCandidateCode(taskPackage, repo, candidateCode);
      res.json({ report });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Candidate evaluation failed',
      });
    }
  });

  app.post('/api/harbor/export', async (req, res) => {
    try {
      const { taskPackage } = req.body as { taskPackage?: TaskPackage };
      if (!taskPackage || typeof taskPackage !== 'object' || !taskPackage.repoId) {
        res.status(400).json({ error: 'Valid taskPackage payload with repoId is required' });
        return;
      }
      const repo = findRepositoryById(taskPackage.repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${taskPackage.repoId}" not found` });
        return;
      }
      const exported = await writeHarborPackageToDisk(taskPackage, repo);
      res.json(exported);
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Harbor v0.25.x export failed',
      });
    }
  });

  app.post('/api/harbor/generate-suite', async (req, res) => {
    try {
      const { repoId, existingTitles, startIndex } = req.body as {
        repoId?: string;
        existingTitles?: string[];
        startIndex?: number;
      };
      if (!repoId || typeof repoId !== 'string') {
        res.status(400).json({ error: 'repoId is required' });
        return;
      }
      const repo = findRepositoryById(repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${repoId}" not found` });
        return;
      }
      const suite = await generateFiveTaskHarborSuite(
        repo,
        Array.isArray(existingTitles) ? existingTitles : [],
        typeof startIndex === 'number' && startIndex > 0 ? startIndex : 101,
      );
      res.json(suite);
    } catch (err) {
      const message = err instanceof Error ? err.message : '5-task Harbor suite generation failed';
      const customStatus = (err as { statusCode?: number }).statusCode;
      res.status(typeof customStatus === 'number' ? customStatus : 500).json({ error: message });
    }
  });

  app.post('/api/pipeline/generate', async (req, res) => {
    try {
      const { repoId, variationAxis, difficulty, customDirective, existingTitles, nextId } =
        req.body as {
          repoId?: string;
          variationAxis?: VariationAxis;
          difficulty?: TaskDifficulty;
          customDirective?: string;
          existingTitles?: string[];
          nextId?: string;
        };

      if (!repoId || typeof repoId !== 'string') {
        res.status(400).json({ error: 'repoId is required' });
        return;
      }
      const repo = findRepositoryById(repoId);
      if (!repo) {
        res.status(404).json({ error: `Repository "${repoId}" not found` });
        return;
      }

      const safeAxis: VariationAxis =
        variationAxis && VARIATION_AXES.includes(variationAxis)
          ? variationAxis
          : 'Eligibility & Thresholds';
      const safeDifficulty: TaskDifficulty =
        difficulty === 'Standard' || difficulty === 'Advanced' || difficulty === 'Expert'
          ? difficulty
          : 'Standard';

      const result = await generateAndValidateTaskPackage({
        repo,
        variationAxis: safeAxis,
        difficulty: safeDifficulty,
        customDirective:
          typeof customDirective === 'string' ? customDirective.trim().slice(0, 400) : undefined,
        existingTitles: Array.isArray(existingTitles)
          ? existingTitles.filter((t): t is string => typeof t === 'string').slice(0, 20)
          : [],
        nextId:
          typeof nextId === 'string' && /^PKG-\d{3,4}$/.test(nextId)
            ? nextId
            : `PKG-${String(Date.now()).slice(-3)}`,
      });

      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Task generation failed';
      const customStatus = (err as { statusCode?: number }).statusCode;
      const status =
        typeof customStatus === 'number' && customStatus >= 400 && customStatus < 600
          ? customStatus
          : message.includes('GEMINI_API_KEY')
            ? 400
            : 500;
      res.status(status).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`BenchForge server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
