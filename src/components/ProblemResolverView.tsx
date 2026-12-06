import { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Download,
  GitBranch,
  Loader2,
  Play,
  RefreshCw,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  ProblemResolutionResult,
  ProblemVerificationReport,
  RepositorySnapshot,
  SuiteRunResult,
} from '../lib/types';
import { computeLineDiff } from '../lib/variationAnalyzer';

interface ProblemResolverViewProps {
  repositories: RepositorySnapshot[];
  initialRepoId?: string;
  onOpenImportGithub: () => void;
  onRepoUpdated: (repo: RepositorySnapshot) => void;
}

type ResultTab = 'diff' | 'edit' | 'suites';

const EXAMPLE_PROBLEMS: Record<string, string[]> = {
  'repo-cart-core': [
    'Support promo codes with minimum spend thresholds and category exclusions while keeping getSummary() non-negative',
    'Prevent duplicate SKU additions with differing unit prices from silently overwriting or using stale unit prices',
  ],
  'repo-task-queue': [
    'Add dead-letter quarantine after maxAttempts failures with requeueDeadLetter(id) recovery',
    'Prevent starvation of lower-priority queued jobs by boosting age-weighted priority after waiting ticks',
  ],
  'repo-rate-guard': [
    'Ensure checkAndConsume() rolls back atomically when a weighted request exceeds remaining burst capacity',
    'Add temporary cooldown blocking after repeated consecutive quota rejections',
  ],
};

function SuiteCasesCard({ suite }: { suite: SuiteRunResult }) {
  return (
    <div className="border border-slate-200 rounded-md overflow-hidden bg-white">
      <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
        <span className="font-medium text-slate-800">{suite.suiteName}</span>
        <span className="font-mono tabular-nums text-slate-500">
          {suite.passedCount}/{suite.total} passed · {suite.durationMs}ms
        </span>
      </div>
      {suite.compileError && (
        <div className="p-3 bg-red-50 border-b border-red-200 text-xs font-mono text-red-800 whitespace-pre-wrap">
          {suite.compileError}
        </div>
      )}
      {suite.cases.length === 0 ? (
        <div className="px-3.5 py-2.5 text-xs text-slate-500">No test cases executed.</div>
      ) : (
        <ul className="divide-y divide-slate-100 text-xs">
          {suite.cases.map((tc) => (
            <li key={tc.name} className="px-3.5 py-2">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-slate-800 min-w-0">
                  {tc.passed ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" aria-hidden="true" />
                  ) : (
                    <XCircle className="h-3.5 w-3.5 text-red-700 shrink-0" aria-hidden="true" />
                  )}
                  <span className="truncate">{tc.name}</span>
                </span>
                <span className="font-mono tabular-nums text-slate-400 shrink-0">
                  {tc.durationMs}ms
                </span>
              </div>
              {tc.error && (
                <div className="mt-1 ml-5.5 font-mono text-[11px] text-red-700 bg-red-50/70 px-2 py-1 rounded">
                  {tc.error}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ProblemResolverView({
  repositories,
  initialRepoId,
  onOpenImportGithub,
  onRepoUpdated,
}: ProblemResolverViewProps) {
  const [selectedRepoId, setSelectedRepoId] = useState<string>(
    initialRepoId || repositories[0]?.id || '',
  );

  useEffect(() => {
    if (initialRepoId && repositories.some((r) => r.id === initialRepoId)) {
      setSelectedRepoId(initialRepoId);
    }
  }, [initialRepoId, repositories]);

  const selectedRepo = repositories.find((r) => r.id === selectedRepoId) ?? repositories[0];
  const [targetFile, setTargetFile] = useState<string>(selectedRepo?.entryFile ?? '');

  useEffect(() => {
    if (selectedRepo) {
      setTargetFile(selectedRepo.entryFile);
    }
  }, [selectedRepo?.id, selectedRepo?.entryFile]);

  const [problemStatement, setProblemStatement] = useState('');
  const [errorContext, setErrorContext] = useState('');
  const [isResolving, setIsResolving] = useState(false);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [result, setResult] = useState<ProblemResolutionResult | null>(null);

  const [activeTab, setActiveTab] = useState<ResultTab>('diff');
  const [editedCode, setEditedCode] = useState('');
  const [editedTests, setEditedTests] = useState('');
  const [isReverifying, setIsReverifying] = useState(false);
  const [isApplying, setIsApplying] = useState(false);
  const [applySuccess, setApplySuccess] = useState(false);

  const diffLines = useMemo(() => {
    if (!result) return [];
    return computeLineDiff(result.originalCode, editedCode || result.resolvedCode);
  }, [result, editedCode]);

  const addedCount = diffLines.filter((d) => d.type === 'added').length;
  const removedCount = diffLines.filter((d) => d.type === 'removed').length;

  const suggestions =
    EXAMPLE_PROBLEMS[selectedRepo?.id ?? ''] ?? [
      'Fix edge-case bugs or null/boundary handling in the selected module and add deterministic unit tests',
      'Implement missing validation or error handling without breaking existing exported behavior',
    ];

  const handleResolve = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRepo) return;
    if (!problemStatement.trim()) {
      setResolveError('Describe the problem, bug, or feature you want to resolve.');
      return;
    }

    setIsResolving(true);
    setResolveError(null);
    setApplySuccess(false);

    try {
      const resp = await fetch('/api/repos/resolve-problem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoId: selectedRepo.id,
          targetFile,
          problemStatement: problemStatement.trim(),
          errorContext: errorContext.trim() || undefined,
        }),
      });
      const data = (await resp.json()) as {
        resolution?: ProblemResolutionResult;
        error?: string;
      };
      if (!resp.ok || !data.resolution) {
        throw new Error(data.error ?? 'Failed to resolve problem');
      }
      setResult(data.resolution);
      setEditedCode(data.resolution.resolvedCode);
      setEditedTests(data.resolution.verificationTests);
      setActiveTab('diff');
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : 'Problem resolution failed');
    } finally {
      setIsResolving(false);
    }
  };

  const handleReverify = async () => {
    if (!result) return;
    setIsReverifying(true);
    setResolveError(null);
    try {
      const resp = await fetch('/api/repos/verify-fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoId: result.repoId,
          targetFile: result.targetFile,
          resolvedCode: editedCode,
          verificationTests: editedTests,
        }),
      });
      const data = (await resp.json()) as {
        verification?: ProblemVerificationReport;
        error?: string;
      };
      if (!resp.ok || !data.verification) {
        throw new Error(data.error ?? 'Re-verification failed');
      }
      setResult((prev) =>
        prev
          ? {
              ...prev,
              resolvedCode: editedCode,
              verificationTests: editedTests,
              verification: data.verification!,
            }
          : prev,
      );
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : 'Re-verification failed');
    } finally {
      setIsReverifying(false);
    }
  };

  const handleApplyToSnapshot = async () => {
    if (!result || !selectedRepo || selectedRepo.sourceType !== 'github') return;
    setIsApplying(true);
    setResolveError(null);
    try {
      const resp = await fetch(`/api/repos/${encodeURIComponent(selectedRepo.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          updateFile: {
            path: result.targetFile,
            content: editedCode,
          },
        }),
      });
      const data = (await resp.json()) as { repository?: RepositorySnapshot; error?: string };
      if (!resp.ok || !data.repository) {
        throw new Error(data.error ?? 'Failed to apply fix to repository snapshot');
      }
      onRepoUpdated(data.repository);
      setApplySuccess(true);
    } catch (err) {
      setResolveError(err instanceof Error ? err.message : 'Failed to apply fix');
    } finally {
      setIsApplying(false);
    }
  };

  const handleDownloadFile = () => {
    if (!result) return;
    const blob = new Blob([editedCode], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = result.targetFile.split('/').pop() || 'resolved.ts';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPatch = () => {
    if (!result) return;
    const patchHeader = `--- a/${result.targetFile}\n+++ b/${result.targetFile}\n`;
    const body = diffLines
      .map((line) => {
        if (line.type === 'added') return `+${line.text}`;
        if (line.type === 'removed') return `-${line.text}`;
        return ` ${line.text}`;
      })
      .join('\n');
    const blob = new Blob([`${patchHeader}${body}\n`], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${result.id.toLowerCase()}-${result.repoSlug.replace('/', '-')}.patch`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            Resolve Project Problem
          </h1>
          <p className="mt-1 text-sm text-slate-600 max-w-3xl leading-relaxed">
            Import your GitHub project or choose any repository snapshot, describe a bug or
            missing behavior, and generate a sandbox-verified patch with reproduction tests.
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenImportGithub}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 whitespace-nowrap shrink-0"
        >
          <GitBranch className="h-3.5 w-3.5 text-blue-700" aria-hidden="true" />
          <span>Import GitHub Repo</span>
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Problem Input Form */}
        <form
          onSubmit={handleResolve}
          className="lg:col-span-5 bg-white border border-slate-200 rounded-lg p-5 space-y-4"
        >
          <div className="space-y-1.5">
            <label htmlFor="resolver-repo" className="block text-sm font-medium text-slate-900">
              Repository
            </label>
            <select
              id="resolver-repo"
              value={selectedRepo?.id ?? ''}
              onChange={(e) => setSelectedRepoId(e.target.value)}
              className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-blue-600"
            >
              {repositories.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.sourceType === 'github' ? '[GitHub] ' : ''}
                  {repo.name} ({repo.slug}@{repo.versionTag})
                </option>
              ))}
            </select>
          </div>

          {selectedRepo && (
            <div className="space-y-1.5">
              <label htmlFor="resolver-file" className="block text-sm font-medium text-slate-900">
                Target Source File
              </label>
              <select
                id="resolver-file"
                value={targetFile}
                onChange={(e) => setTargetFile(e.target.value)}
                className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-blue-600"
              >
                {selectedRepo.sourceFiles.map((file) => (
                  <option key={file.path} value={file.path}>
                    {file.path}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="problem-desc" className="block text-sm font-medium text-slate-900">
              Problem or Feature to Resolve
            </label>
            <textarea
              id="problem-desc"
              rows={4}
              value={problemStatement}
              onChange={(e) => setProblemStatement(e.target.value)}
              placeholder="Describe the bug, failing edge case, or missing feature in your project..."
              className="w-full p-2.5 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
            />
            <div className="space-y-1 pt-0.5">
              <span className="text-xs text-slate-500">Example prompts:</span>
              <div className="flex flex-col gap-1">
                {suggestions.map((text, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => setProblemStatement(text)}
                    className="text-left text-xs text-blue-700 hover:text-blue-900 hover:underline"
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="error-context" className="block text-xs font-medium text-slate-700">
              Error Log or Reproduction Input (optional)
            </label>
            <textarea
              id="error-context"
              rows={2}
              value={errorContext}
              onChange={(e) => setErrorContext(e.target.value)}
              placeholder="Paste stack trace, failing assertion, or example input/output..."
              className="w-full p-2.5 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="pt-3 border-t border-slate-200 flex items-center justify-end">
            <button
              type="submit"
              disabled={isResolving || !selectedRepo}
              className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-60"
            >
              {isResolving ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Wrench className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{isResolving ? 'Diagnosing & Verifying...' : 'Diagnose & Resolve'}</span>
            </button>
          </div>
        </form>

        {/* Resolution Output Panel */}
        <div className="lg:col-span-7 space-y-4">
          {resolveError && (
            <div
              role="alert"
              className="bg-red-50 border border-red-200 rounded-lg p-4 text-xs text-red-900 flex items-start gap-2"
            >
              <XCircle className="h-4 w-4 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{resolveError}</span>
            </div>
          )}

          {isResolving && (
            <div
              role="status"
              className="bg-white border border-slate-200 rounded-lg p-6 flex items-center gap-3 text-sm text-slate-700"
            >
              <Loader2 className="h-4 w-4 animate-spin text-blue-700 shrink-0" aria-hidden="true" />
              <span>
                Inspecting {targetFile}, synthesizing fix with Gemini, and verifying Fail-to-Pass in
                the sandbox...
              </span>
            </div>
          )}

          {!result && !isResolving && (
            <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3 text-sm text-slate-600">
              <h2 className="text-sm font-semibold text-slate-900">How Problem Resolution Works</h2>
              <ol className="space-y-2 text-xs text-slate-600 list-decimal list-inside leading-relaxed">
                <li>
                  Reads your target source file, supporting modules, and existing regression tests.
                </li>
                <li>
                  Synthesizes a root-cause diagnosis, updated implementation, and reproduction test
                  suite.
                </li>
                <li>
                  Verifies in the isolated sandbox that the original code fails the reproduction
                  test while the patched code passes both the new test and existing regression tests.
                </li>
                <li>
                  Lets you inspect the line diff, edit and re-verify, apply the fix to your imported
                  repo snapshot, or download a <span className="font-mono">.patch</span> file.
                </li>
              </ol>
            </div>
          )}

          {result && (
            <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-5">
              {/* Header */}
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div>
                  <div className="text-xs font-mono text-slate-500">
                    {result.id} · {result.repoSlug} · {result.targetFile} · {result.modelUsed}
                  </div>
                  <h2 className="text-base font-semibold text-slate-900 mt-1">
                    Resolution &amp; Verification Report
                  </h2>
                </div>
                <span
                  className={`inline-flex items-center gap-1.5 text-xs font-mono font-medium shrink-0 ${
                    result.verification.overallPassed ? 'text-emerald-700' : 'text-amber-700'
                  }`}
                >
                  {result.verification.overallPassed ? (
                    <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <AlertCircle className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>
                    {result.verification.overallPassed
                      ? 'Verified Fix'
                      : 'Partial Verification'}
                  </span>
                </span>
              </div>

              {/* 3-Check Verification Strip */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                  <div className="flex items-center gap-1.5 font-medium text-slate-800">
                    {result.verification.originalFailsProblemTest ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-red-700 shrink-0" />
                    )}
                    <span>Original Reproduces Bug</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">
                    {result.verification.originalFailsProblemTest
                      ? 'Confirmed test fails before fix'
                      : 'Test passed before fix'}
                  </p>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                  <div className="flex items-center gap-1.5 font-medium text-slate-800">
                    {result.verification.resolvedPassesProblemTest ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-red-700 shrink-0" />
                    )}
                    <span>Fix Passes Problem Test</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">
                    {result.verification.resolvedProblemSuite.passedCount}/
                    {result.verification.resolvedProblemSuite.total} tests passed
                  </p>
                </div>

                <div className="p-3 bg-slate-50 border border-slate-200 rounded-md">
                  <div className="flex items-center gap-1.5 font-medium text-slate-800">
                    {result.verification.resolvedPassesRegression ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 shrink-0" />
                    ) : (
                      <XCircle className="h-3.5 w-3.5 text-red-700 shrink-0" />
                    )}
                    <span>Regression Preserved</span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">
                    {result.verification.hasRegressionSuite
                      ? `${result.verification.resolvedRegressionSuite.passedCount}/${result.verification.resolvedRegressionSuite.total} regression tests`
                      : 'No baseline suite supplied'}
                  </p>
                </div>
              </div>

              {/* Diagnosis & Fix Summary */}
              <div className="space-y-2 border-t border-slate-200 pt-4">
                <div className="text-xs font-semibold text-slate-900">Root Cause Diagnosis</div>
                <p className="text-xs text-slate-700 leading-relaxed">{result.diagnosis}</p>
                <ul className="space-y-1 text-xs text-slate-600 list-disc list-inside pt-1">
                  {result.fixSummary.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              </div>

              {/* Tabs */}
              <div className="border-t border-slate-200 pt-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div
                    role="tablist"
                    className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit"
                  >
                    {(
                      [
                        ['diff', `Patch Diff (+${addedCount} / -${removedCount})`],
                        ['edit', 'Edit & Re-verify'],
                        ['suites', 'Test Suites'],
                      ] as const
                    ).map(([tabId, label]) => (
                      <button
                        key={tabId}
                        role="tab"
                        type="button"
                        aria-selected={activeTab === tabId}
                        onClick={() => setActiveTab(tabId)}
                        className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
                          activeTab === tabId
                            ? 'bg-white text-slate-900 shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {selectedRepo?.sourceType === 'github' && (
                      <button
                        type="button"
                        onClick={handleApplyToSnapshot}
                        disabled={isApplying}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 rounded-md hover:bg-emerald-800 disabled:opacity-60"
                      >
                        {applySuccess ? (
                          <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Play className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>
                          {applySuccess
                            ? 'Applied to Repo'
                            : isApplying
                              ? 'Applying...'
                              : 'Apply Fix to Repo'}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={handleDownloadFile}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>File</span>
                    </button>
                    <button
                      type="button"
                      onClick={handleDownloadPatch}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>.patch</span>
                    </button>
                  </div>
                </div>

                {activeTab === 'diff' && (
                  <div className="border border-slate-200 rounded-md overflow-hidden">
                    <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 text-xs font-mono text-slate-600">
                      {result.targetFile}
                    </div>
                    <pre className="p-3 text-xs font-mono overflow-x-auto max-h-[420px] overflow-y-auto leading-relaxed bg-white">
                      {diffLines.map((line, i) => (
                        <div
                          key={i}
                          className={
                            line.type === 'added'
                              ? 'bg-emerald-50 text-emerald-900 px-2'
                              : line.type === 'removed'
                                ? 'bg-red-50 text-red-900 px-2'
                                : 'text-slate-700 px-2'
                          }
                        >
                          <span className="inline-block w-4 select-none opacity-60">
                            {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                          </span>
                          {line.text}
                        </div>
                      ))}
                    </pre>
                  </div>
                )}

                {activeTab === 'edit' && (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-700">
                        Resolved Code ({result.targetFile})
                      </label>
                      <textarea
                        rows={12}
                        value={editedCode}
                        onChange={(e) => {
                          setEditedCode(e.target.value);
                          setApplySuccess(false);
                        }}
                        className="w-full p-3 text-xs font-mono bg-slate-50 border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-blue-600"
                      />
                    </div>
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-slate-700">
                        Verification Tests
                      </label>
                      <textarea
                        rows={8}
                        value={editedTests}
                        onChange={(e) => setEditedTests(e.target.value)}
                        className="w-full p-3 text-xs font-mono bg-slate-50 border border-slate-300 rounded-md text-slate-900 focus:outline-none focus:border-blue-600"
                      />
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        onClick={handleReverify}
                        disabled={isReverifying}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-60"
                      >
                        <RefreshCw
                          className={`h-3.5 w-3.5 ${isReverifying ? 'animate-spin' : ''}`}
                          aria-hidden="true"
                        />
                        <span>{isReverifying ? 'Re-verifying...' : 'Re-verify in Sandbox'}</span>
                      </button>
                    </div>
                  </div>
                )}

                {activeTab === 'suites' && (
                  <div className="space-y-3">
                    <SuiteCasesCard suite={result.verification.originalProblemSuite} />
                    <SuiteCasesCard suite={result.verification.resolvedProblemSuite} />
                    {result.verification.hasRegressionSuite && (
                      <SuiteCasesCard suite={result.verification.resolvedRegressionSuite} />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
