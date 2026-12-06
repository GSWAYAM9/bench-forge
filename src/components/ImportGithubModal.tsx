import { useState } from 'react';
import { GitBranch, Loader2, X, XCircle } from 'lucide-react';
import type { RepositorySnapshot } from '../lib/types';

interface ImportGithubModalProps {
  open: boolean;
  onClose: () => void;
  onImported: (repo: RepositorySnapshot) => void;
}

export function ImportGithubModal({ open, onClose, onImported }: ImportGithubModalProps) {
  const [repoUrl, setRepoUrl] = useState('');
  const [branch, setBranch] = useState('');
  const [entryFile, setEntryFile] = useState('');
  const [generateBaseline, setGenerateBaseline] = useState(true);
  const [isImporting, setIsImporting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoUrl.trim()) {
      setErrorMessage('Enter a public GitHub repository URL or owner/repo.');
      return;
    }

    setIsImporting(true);
    setErrorMessage(null);

    try {
      const resp = await fetch('/api/repos/import-github', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoUrl: repoUrl.trim(),
          branch: branch.trim() || undefined,
          entryFile: entryFile.trim() || undefined,
          generateBaselineIfMissing: generateBaseline,
        }),
      });
      const data = (await resp.json()) as { repository?: RepositorySnapshot; error?: string };
      if (!resp.ok || !data.repository) {
        throw new Error(data.error ?? 'Failed to import GitHub repository');
      }
      onImported(data.repository);
      setRepoUrl('');
      setBranch('');
      setEntryFile('');
      onClose();
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'GitHub import failed');
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-github-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
    >
      <div className="w-full max-w-lg bg-white border border-slate-200 rounded-lg shadow-lg overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <div className="flex items-center gap-2">
            <GitBranch className="h-4 w-4 text-blue-700" aria-hidden="true" />
            <h2 id="import-github-title" className="text-base font-semibold text-slate-900">
              Import GitHub Repository
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            aria-label="Close modal"
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <p className="text-xs text-slate-600 leading-relaxed">
            Clone any public TypeScript or JavaScript GitHub repository into BenchForge. Once
            imported, you can inspect its files, run tests, generate task packages, and resolve
            issues directly in the sandbox.
          </p>

          <div className="space-y-1.5">
            <label htmlFor="gh-repo-url" className="block text-sm font-medium text-slate-900">
              GitHub Repository URL or Slug
            </label>
            <input
              id="gh-repo-url"
              type="text"
              value={repoUrl}
              onChange={(e) => setRepoUrl(e.target.value)}
              placeholder="https://github.com/owner/repo or owner/repo"
              className="w-full h-9 px-3 text-sm bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="gh-branch" className="block text-xs font-medium text-slate-700">
                Branch or Tag (optional)
              </label>
              <input
                id="gh-branch"
                type="text"
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                placeholder="Default branch"
                className="w-full h-9 px-3 text-xs bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="gh-entry" className="block text-xs font-medium text-slate-700">
                Target Entry File (optional)
              </label>
              <input
                id="gh-entry"
                type="text"
                value={entryFile}
                onChange={(e) => setEntryFile(e.target.value)}
                placeholder="Auto-detect best module"
                className="w-full h-9 px-3 text-xs font-mono bg-white border border-slate-300 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-blue-600"
              />
            </div>
          </div>

          <label className="flex items-start gap-2.5 text-xs text-slate-600 cursor-pointer">
            <input
              type="checkbox"
              checked={generateBaseline}
              onChange={(e) => setGenerateBaseline(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-blue-700 focus:ring-blue-600"
            />
            <span>
              Automatically synthesize starter baseline regression tests with Gemini if the
              repository has no sandbox-runnable test file.
            </span>
          </label>

          {errorMessage && (
            <div
              role="alert"
              className="p-3 bg-red-50 border border-red-200 rounded-md text-xs text-red-800 flex items-start gap-2"
            >
              <XCircle className="h-4 w-4 text-red-700 shrink-0 mt-0.5" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          )}

          <div className="pt-3 border-t border-slate-200 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              disabled={isImporting}
              className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isImporting}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-60"
            >
              {isImporting && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              <span>{isImporting ? 'Cloning & Indexing...' : 'Import Repository'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
