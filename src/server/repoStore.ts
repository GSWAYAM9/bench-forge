import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAMPLE_REPOSITORIES } from '../lib/repositories.ts';
import type { RepositorySnapshot } from '../lib/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORE_DIR = path.resolve(__dirname, '../../.benchforge');
const STORE_FILE = path.join(STORE_DIR, 'imported-repos.json');

let importedReposCache: RepositorySnapshot[] | null = null;

function loadImportedRepos(): RepositorySnapshot[] {
  if (importedReposCache !== null) {
    return importedReposCache;
  }
  if (!existsSync(STORE_FILE)) {
    importedReposCache = [];
    return importedReposCache;
  }
  try {
    const raw = readFileSync(STORE_FILE, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    importedReposCache = Array.isArray(parsed) ? (parsed as RepositorySnapshot[]) : [];
  } catch {
    importedReposCache = [];
  }
  return importedReposCache;
}

function saveImportedRepos(repos: RepositorySnapshot[]): void {
  importedReposCache = repos;
  mkdirSync(STORE_DIR, { recursive: true });
  writeFileSync(STORE_FILE, `${JSON.stringify(repos, null, 2)}\n`, 'utf8');
}

export function listAllRepositories(): RepositorySnapshot[] {
  return [...SAMPLE_REPOSITORIES, ...loadImportedRepos()];
}

export function findRepositoryById(repoId: string): RepositorySnapshot | undefined {
  return listAllRepositories().find((repo) => repo.id === repoId);
}

export function upsertImportedRepository(repo: RepositorySnapshot): RepositorySnapshot {
  const existing = loadImportedRepos();
  const next = [repo, ...existing.filter((item) => item.id !== repo.id)];
  saveImportedRepos(next);
  return repo;
}

export function updateImportedRepository(
  repoId: string,
  updater: (repo: RepositorySnapshot) => RepositorySnapshot,
): RepositorySnapshot | null {
  const existing = loadImportedRepos();
  const idx = existing.findIndex((item) => item.id === repoId);
  if (idx === -1) {
    return null;
  }
  const updated = updater(existing[idx]);
  const next = [...existing];
  next[idx] = updated;
  saveImportedRepos(next);
  return updated;
}

export function removeImportedRepository(repoId: string): boolean {
  const existing = loadImportedRepos();
  const next = existing.filter((item) => item.id !== repoId);
  if (next.length === existing.length) {
    return false;
  }
  saveImportedRepos(next);
  return true;
}
