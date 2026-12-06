#!/usr/bin/env bash
set -uo pipefail

mkdir -p /logs/verifier
cd /app

cp /tests/feature.test.ts "packages/zod/src/v4/classic/tests/__benchforge_feature.test.ts"

cleanup() {
  rm -f "packages/zod/src/v4/classic/tests/__benchforge_feature.test.ts"
}
trap cleanup EXIT

# 1. Existing regression suite (pass_to_pass)
if ! pnpm exec vitest run "packages/zod/src/v4/classic/tests/coerce.test.ts" --no-color > /logs/verifier/regression.log 2>&1; then
  echo "0.0" > /logs/verifier/reward.txt
  exit 0
fi

# 2. New feature suite (fail_to_pass)
pnpm exec vitest run "packages/zod/src/v4/classic/tests/__benchforge_feature.test.ts" --reporter=json --outputFile=/logs/verifier/feature-results.json --no-color > /logs/verifier/feature.log 2>&1 || true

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
fs.writeFileSync("/logs/verifier/reward.txt", String(reward) + "\n");
'
