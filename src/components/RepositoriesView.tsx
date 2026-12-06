import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Loader2,
  Play,
  Sparkles,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { RepositorySnapshot, SuiteRunResult } from '../lib/types';

interface RepositoriesViewProps {
  repositories: RepositorySnapshot[];
  selectedRepoId: string;
  onSelectRepo: (repoId: string) => void;
  onGenerateForRepo: (repoId: string) => void;
  onResolveForRepo: (repoId: string) => void;
  onOpenImportGithub: () => void;
  onRepoUpdated: (repo: RepositorySnapshot) => void;
  onRepoRemoved: (repoId: string) => void;
}

export function RepositoriesView({
  repositories,
  selectedRepoId,
  onSelectRepo,
  onGenerateForRepo,
  onResolveForRepo,
  onOpenImportGithub,
  onRepoUpdated,
  onRepoRemoved,
}: RepositoriesViewProps) {
  const activeRepo =
    repositories.find((r) => r.id === selectedRepoId) ?? repositories[0];

  const [activeFileTab, setActiveFileTab] = useState<'source' | 'regression'>('source');
  const [viewedSourcePath, setViewedSourcePath] = useState<string>(activeRepo?.entryFile ?? '');
  const [baselineResults, setBaselineResults] = useState<Record<string, SuiteRunResult>>({});
  const [runningRepoId, setRunningRepoId] = useState<string | null>(null);
  const [isUpdatingRepo, setIsUpdatingRepo] = useState(false);
  const [isSynthesizingBaseline, setIsSynthesizingBaseline] = useState(false);
  const [loadingStarter, setLoadingStarter] = useState<'zod' | 'click' | 'jsoncpp' | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  useEffect(() => {
    if (activeRepo) {
      setViewedSourcePath(activeRepo.entryFile);
      setActiveFileTab('source');
    }
  }, [activeRepo?.id, activeRepo?.entryFile]);

  if (!activeRepo) {
    return (
      <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-sm text-slate-600 space-y-3">
        <p>No repositories loaded.</p>
        <button
          type="button"
          onClick={onOpenImportGithub}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800"
        >
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Import GitHub Repository</span>
        </button>
      </div>
    );
  }

  const activeSource =
    activeRepo.sourceFiles.find((f) => f.path === viewedSourcePath) ??
    activeRepo.sourceFiles.find((f) => f.path === activeRepo.entryFile) ??
    activeRepo.sourceFiles[0];
  const latestRun = baselineResults[activeRepo.id];

  const handleRunBaseline = async () => {
    setRunningRepoId(activeRepo.id);
    setRunError(null);
    try {
      const resp = await fetch('/api/repos/baseline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoId: activeRepo.id }),
      });
      const data = (await resp.json()) as { result?: SuiteRunResult; error?: string };
      if (!resp.ok || !data.result) {
        throw new Error(data.error ?? 'Failed to run baseline tests');
      }
      setBaselineResults((prev) => ({ ...prev, [activeRepo.id]: data.result! }));
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Baseline run failed');
    } finally {
      setRunningRepoId(null);
    }
  };

  const handleUpdateImportedConfig = async (patch: {
    entryFile?: string;
    regressionTestPath?: string;
  }) => {
    if (activeRepo.sourceType !== 'github') return;
    setIsUpdatingRepo(true);
    setRunError(null);
    try {
      const resp = await fetch(`/api/repos/${encodeURIComponent(activeRepo.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = (await resp.json()) as { repository?: RepositorySnapshot; error?: string };
      if (!resp.ok || !data.repository) {
        throw new Error(data.error ?? 'Failed to update repository configuration');
      }
      onRepoUpdated(data.repository);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Failed to update repository');
    } finally {
      setIsUpdatingRepo(false);
    }
  };

  const handleSynthesizeBaseline = async () => {
    if (activeRepo.sourceType !== 'github') return;
    setIsSynthesizingBaseline(true);
    setRunError(null);
    try {
      const resp = await fetch(
        `/api/repos/${encodeURIComponent(activeRepo.id)}/generate-baseline`,
        { method: 'POST' },
      );
      const data = (await resp.json()) as { repository?: RepositorySnapshot; error?: string };
      if (!resp.ok || !data.repository) {
        throw new Error(data.error ?? 'Failed to synthesize baseline tests');
      }
      onRepoUpdated(data.repository);
      setActiveFileTab('regression');
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Baseline synthesis failed');
    } finally {
      setIsSynthesizingBaseline(false);
    }
  };

  const handleSetupStarter = async (starter: 'zod' | 'click' | 'jsoncpp') => {
    setLoadingStarter(starter);
    setRunError(null);
    try {
      const resp = await fetch('/api/repos/setup-starter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ starter }),
      });
      const data = (await resp.json()) as { repository?: RepositorySnapshot; error?: string };
      if (!resp.ok || !data.repository) {
        throw new Error(data.error ?? `Failed to load starter ${starter}`);
      }
      onRepoUpdated(data.repository);
      onSelectRepo(data.repository.id);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Failed to set up starter repo');
    } finally {
      setLoadingStarter(null);
    }
  };

  const handleRemoveRepo = async () => {
    if (activeRepo.sourceType !== 'github') return;
    setRunError(null);
    try {
      const resp = await fetch(`/api/repos/${encodeURIComponent(activeRepo.id)}`, {
        method: 'DELETE',
      });
      if (!resp.ok) {
        throw new Error('Failed to remove imported repository');
      }
      onRepoRemoved(activeRepo.id);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : 'Failed to remove repository');
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Target Repositories
          </h1>
          <p className="mt-1.5 text-sm text-slate-600 max-w-3xl leading-relaxed">
            Built-in benchmark snapshots and imported GitHub projects. Inspect files, run
            baseline suites, generate coding tasks, or resolve problems directly in the sandbox.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenImportGithub}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 whitespace-nowrap shrink-0"
        >
          <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Import GitHub Repo</span>
        </button>
      </div>

      {/* Compulsory Track 1 Starter Repositories */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-600">
            Track 1 Compulsory Starter Repositories
          </h2>
          <span className="text-[11px] text-slate-500">
            Harbor v0.25.x base_commit + Dockerfile targets
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
          {(
            [
              { id: 'zod', slug: 'colinhacks/zod', desc: 'TypeScript · pnpm + vitest (local runner ready)' },
              { id: 'click', slug: 'pallets/click', desc: 'Python · pytest (Docker Harbor target)' },
              { id: 'jsoncpp', slug: 'open-source-parsers/jsoncpp', desc: 'C++ · CMake + ctest (Docker Harbor target)' },
            ] as const
          ).map((starter) => {
            const loaded = repositories.find((r) => r.slug === starter.slug);
            return (
              <div
                key={starter.id}
                className="p-3 bg-slate-50 border border-slate-200 rounded-md flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-xs font-mono font-semibold text-slate-900 truncate">
                    {starter.slug}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate">{starter.desc}</div>
                </div>
                <button
                  type="button"
                  onClick={() => (loaded ? onSelectRepo(loaded.id) : void handleSetupStarter(starter.id))}
                  disabled={loadingStarter === starter.id}
                  className="px-2.5 py-1.5 text-[11px] font-medium rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-60 shrink-0"
                >
                  {loadingStarter === starter.id
                    ? 'Loading...'
                    : loaded
                      ? 'Select'
                      : 'Load'}
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Repository selector tabs */}
      <div
        role="tablist"
        aria-label="Working repositories"
        className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit"
      >
        {repositories.map((repo) => {
          const isSelected = repo.id === activeRepo.id;
          return (
            <button
              key={repo.id}
              role="tab"
              type="button"
              aria-selected={isSelected}
              onClick={() => {
                onSelectRepo(repo.id);
                setRunError(null);
              }}
              className={`px-3.5 py-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
                isSelected
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {repo.sourceType === 'github' && (
                <GitBranch className="h-3 w-3 text-blue-700" aria-hidden="true" />
              )}
              <span>
                {repo.name} · {repo.versionTag}
              </span>
            </button>
          );
        })}
      </div>

      {/* Active repo card */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold text-slate-900">{activeRepo.name}</h2>
              {activeRepo.sourceType === 'github' && (
                <span className="px-2 py-0.5 text-[11px] font-medium bg-blue-50 text-blue-800 border border-blue-200 rounded-full">
                  GitHub Import
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span className="font-mono text-slate-700">
                {activeRepo.slug}@{activeRepo.versionTag}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono text-slate-700" title={activeRepo.fullCommitSha || activeRepo.commitSha}>
                base_commit {activeRepo.fullCommitSha || activeRepo.commitSha}
              </span>
              {activeRepo.testRunner && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono text-blue-800 bg-blue-50 px-1.5 py-0.5 rounded">
                    runner: {activeRepo.testRunner}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{activeRepo.stack}</span>
              <span aria-hidden="true">·</span>
              <span>{activeRepo.sourceFiles.length} source files</span>
              {activeRepo.githubUrl && (
                <>
                  <span aria-hidden="true">·</span>
                  <a
                    href={activeRepo.githubUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-blue-700 hover:underline"
                  >
                    <span>GitHub</span>
                    <ExternalLink className="h-3 w-3" aria-hidden="true" />
                  </a>
                </>
              )}
            </div>
            <p className="text-sm text-slate-600 max-w-2xl pt-1 leading-relaxed">
              {activeRepo.summary}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleRunBaseline}
              disabled={runningRepoId === activeRepo.id}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
              <span>
                {runningRepoId === activeRepo.id ? 'Running...' : 'Run Baseline Tests'}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onResolveForRepo(activeRepo.id)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap"
            >
              <Wrench className="h-3.5 w-3.5 text-blue-700" aria-hidden="true" />
              <span>Resolve a Problem</span>
            </button>
            <button
              type="button"
              onClick={() => onGenerateForRepo(activeRepo.id)}
              className="px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 whitespace-nowrap"
            >
              Generate Task
            </button>
            {activeRepo.sourceType === 'github' && (
              <button
                type="button"
                onClick={handleRemoveRepo}
                title="Remove imported repository"
                className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-medium text-red-700 bg-white border border-red-200 rounded-md hover:bg-red-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {/* GitHub Repo Configuration Bar */}
        {activeRepo.sourceType === 'github' && (
          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-md grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
            <div className="space-y-1">
              <label htmlFor="gh-entry-select" className="block text-xs font-medium text-slate-700">
                Active Target Entry File
              </label>
              <select
                id="gh-entry-select"
                value={activeRepo.entryFile}
                disabled={isUpdatingRepo}
                onChange={(e) => void handleUpdateImportedConfig({ entryFile: e.target.value })}
                className="w-full h-8 px-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
              >
                {activeRepo.sourceFiles.map((f) => (
                  <option key={f.path} value={f.path}>
                    {f.path}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="gh-test-select" className="block text-xs font-medium text-slate-700">
                Baseline Regression Test Suite
              </label>
              {activeRepo.availableTestFiles && activeRepo.availableTestFiles.length > 0 ? (
                <select
                  id="gh-test-select"
                  value={activeRepo.regressionTestFile.path}
                  disabled={isUpdatingRepo}
                  onChange={(e) =>
                    void handleUpdateImportedConfig({ regressionTestPath: e.target.value })
                  }
                  className="w-full h-8 px-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900"
                >
                  {activeRepo.availableTestFiles.map((tf) => (
                    <option key={tf.path} value={tf.path}>
                      {tf.path}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="h-8 px-2.5 flex items-center text-xs font-mono bg-white border border-slate-200 rounded-md text-slate-600 truncate">
                  {activeRepo.regressionTestFile.path} (Synthesized)
                </div>
              )}
            </div>

            <div className="flex justify-start md:justify-end">
              <button
                type="button"
                onClick={handleSynthesizeBaseline}
                disabled={isSynthesizingBaseline}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-60"
              >
                {isSynthesizingBaseline ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 text-blue-700" aria-hidden="true" />
                )}
                <span>
                  {isSynthesizingBaseline ? 'Synthesizing...' : 'Regenerate Baseline Tests'}
                </span>
              </button>
            </div>
          </div>
        )}

        {activeRepo.externalDependencies && activeRepo.externalDependencies.length > 0 && (
          <div className="p-3 bg-amber-50 border border-amber-200 rounded-md text-xs text-amber-900 flex items-start gap-2">
            <AlertTriangle className="h-4 w-4 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              <span className="font-semibold">External package imports detected</span> in{' '}
              <span className="font-mono">{activeRepo.entryFile}</span>:{' '}
              <span className="font-mono">{activeRepo.externalDependencies.join(', ')}</span>. The
              in-memory VM sandbox blocks third-party/host imports; select a self-contained module
              above for sandbox execution if tests fail with a module block.
            </span>
          </div>
        )}

        {runError && (
          <div
            role="alert"
            className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800"
          >
            {runError}
          </div>
        )}

        {latestRun && (
          <div className="border border-slate-200 rounded-md overflow-hidden">
            <div
              className={`px-4 py-2.5 flex items-center justify-between text-xs font-medium ${
                latestRun.passed
                  ? 'bg-emerald-50/70 text-emerald-900 border-b border-emerald-200'
                  : 'bg-red-50/70 text-red-900 border-b border-red-200'
              }`}
            >
              <span className="inline-flex items-center gap-1.5">
                {latestRun.passed ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700" aria-hidden="true" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 text-red-700" aria-hidden="true" />
                )}
                <span>
                  {latestRun.passed ? 'Baseline Regression Suite Passed' : 'Baseline Suite Failed'}
                </span>
              </span>
              <span className="font-mono tabular-nums">
                {latestRun.passedCount}/{latestRun.total} tests · {latestRun.durationMs}ms
              </span>
            </div>
            {latestRun.compileError && (
              <div className="p-3 bg-red-50 border-b border-red-200 text-xs font-mono text-red-800 whitespace-pre-wrap">
                {latestRun.compileError}
              </div>
            )}
            <ul className="divide-y divide-slate-100 bg-white text-xs">
              {latestRun.cases.map((tc) => (
                <li key={tc.name} className="px-4 py-2">
                  <div className="flex items-center justify-between gap-3">
                    <span className="flex items-center gap-2 text-slate-700">
                      {tc.passed ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 text-red-700 shrink-0" aria-hidden="true" />
                      )}
                      <span>{tc.name}</span>
                    </span>
                    <span className="font-mono tabular-nums text-slate-400">{tc.durationMs}ms</span>
                  </div>
                  {tc.error && (
                    <div className="mt-1 ml-5.5 font-mono text-[11px] text-red-700 bg-red-50/70 px-2 py-1 rounded">
                      {tc.error}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* File Viewer */}
        <div className="border border-slate-200 rounded-lg overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 bg-slate-50 border-b border-slate-200">
            <div className="flex flex-wrap items-center gap-2">
              {activeRepo.sourceFiles.length > 1 ? (
                <select
                  aria-label="Inspect source file"
                  value={activeSource?.path ?? ''}
                  onChange={(e) => {
                    setViewedSourcePath(e.target.value);
                    setActiveFileTab('source');
                  }}
                  className={`h-7 px-2 text-xs font-mono rounded-md border ${
                    activeFileTab === 'source'
                      ? 'bg-white text-slate-900 border-slate-300'
                      : 'bg-slate-100 text-slate-600 border-slate-200'
                  }`}
                >
                  {activeRepo.sourceFiles.map((file) => (
                    <option key={file.path} value={file.path}>
                      {file.path}
                      {file.path === activeRepo.entryFile ? ' (entry)' : ''}
                    </option>
                  ))}
                </select>
              ) : (
                <button
                  type="button"
                  onClick={() => setActiveFileTab('source')}
                  className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors ${
                    activeFileTab === 'source'
                      ? 'bg-white text-slate-900 border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {activeSource?.path}
                </button>
              )}

              <button
                type="button"
                onClick={() => setActiveFileTab('regression')}
                className={`px-2.5 py-1 text-xs font-mono rounded-md transition-colors ${
                  activeFileTab === 'regression'
                    ? 'bg-white text-slate-900 border border-slate-200'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {activeRepo.regressionTestFile.path}
              </button>
            </div>
            <span className="text-xs font-mono text-slate-400">
              {activeRepo.sourceType === 'github' ? 'GitHub snapshot' : 'Read-only snapshot'}
            </span>
          </div>
          <pre className="p-4 text-xs font-mono text-slate-800 bg-white overflow-x-auto max-h-[460px] overflow-y-auto leading-relaxed">
            {activeFileTab === 'source'
              ? activeSource?.content ?? ''
              : activeRepo.regressionTestFile.content}
          </pre>
        </div>
      </div>
    </div>
  );
}
