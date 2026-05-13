#!/usr/bin/env bash
set -euo pipefail

echo "==> Install"
npm ci

echo "==> Lint + format check"
npm run check

echo "==> Typecheck"
npm run typecheck

echo "==> Build"
npm run build

echo "==> Test"
npm run test:coverage
