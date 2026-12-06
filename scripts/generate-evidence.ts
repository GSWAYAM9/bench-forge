import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SAMPLE_REPOSITORIES, getRepositoryById } from '../src/lib/repositories.ts';
import { SAMPLE_TASK_PACKAGES } from '../src/lib/samplePackages.ts';
import { validateTaskPackage } from '../src/lib/sandboxRunner.ts';
import { analyzeVariation } from '../src/lib/variationAnalyzer.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = path.join(root, 'evidence');
const packagesDir = path.join(outputDir, 'sample-packages');
await mkdir(packagesDir, { recursive: true });

const reports = SAMPLE_TASK_PACKAGES.map((taskPackage) => {
  const repo = getRepositoryById(taskPackage.repoId);
  if (!repo) throw new Error(`Missing repository fixture: ${taskPackage.repoId}`);
  const validation = validateTaskPackage(taskPackage, repo);
  const exported = {
    schemaVersion: '1.0.0',
    exportedAt: new Date().toISOString(),
    taskPackage: { ...taskPackage, lastValidation: validation },
    repositorySnapshot: {
      slug: repo.slug,
      versionTag: repo.versionTag,
      commitSha: repo.commitSha,
      entryFile: repo.entryFile,
      regressionTestPath: repo.regressionTestFile.path,
    },
  };
  return { packageId: taskPackage.id, title: taskPackage.title, repo: repo.slug, validation, exported };
});

const validationBundle = {
  generatedAt: new Date().toISOString(),
  fixtureCount: SAMPLE_REPOSITORIES.length,
  packageCount: reports.length,
  allPackagesPassed: reports.every((report) => report.validation.overallPassed),
  packages: reports.map(({ exported: _exported, ...report }) => report),
};
const variationReport = {
  generatedAt: new Date().toISOString(),
  methodology: 'Jaccard distance over behavioral tags, axis labels, and selected behavior keywords.',
  metrics: analyzeVariation(SAMPLE_TASK_PACKAGES),
};

await Promise.all([
  writeFile(path.join(outputDir, 'sample-validation.json'), `${JSON.stringify(validationBundle, null, 2)}\n`),
  writeFile(path.join(outputDir, 'variation-report.json'), `${JSON.stringify(variationReport, null, 2)}\n`),
  ...reports.map(({ exported, packageId }) =>
    writeFile(path.join(packagesDir, `${packageId.toLowerCase()}.json`), `${JSON.stringify(exported, null, 2)}\n`),
  ),
]);

console.log(`Wrote validation for ${reports.length} sample packages; all passed: ${validationBundle.allPackagesPassed}`);
