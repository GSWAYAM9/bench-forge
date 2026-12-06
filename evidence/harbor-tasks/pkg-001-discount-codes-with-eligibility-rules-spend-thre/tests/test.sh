#!/usr/bin/env bash
set -uo pipefail

mkdir -p /logs/verifier
cd /app
cp /tests/feature.test.ts "tests/__benchforge_feature.test.ts"

if npx tsx --test "tests/cart.regression.test.ts" > /logs/verifier/regression.log 2>&1 && npx tsx --test "tests/__benchforge_feature.test.ts" > /logs/verifier/feature.log 2>&1; then
  echo "1.0" > /logs/verifier/reward.txt
else
  echo "0.0" > /logs/verifier/reward.txt
fi
