#!/usr/bin/env bash
set -euo pipefail

# Build all packages once, then watch
echo "==> Initial build"
npm run build

echo "==> Starting watchers"
# tsup watch in parallel for each package
trap 'kill $(jobs -p) 2>/dev/null || true' EXIT

for pkg in types platform config redaction observability storage git pi-runner approval discord core cli; do
  (cd "packages/$pkg" && npm run dev) &
done

wait
