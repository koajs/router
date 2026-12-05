#!/usr/bin/env bash
set -euo pipefail

main() {
  if missing_baseline_lockfile; then
    npm install --prefix ../.bench-base --package-lock-only --ignore-scripts
  fi
  build_revision . &
  local head_pid=$!
  build_revision ../.bench-base &
  local base_pid=$!
  local build_status=0
  wait "$head_pid" || build_status=$?
  wait "$base_pid" || build_status=$?
  return "$build_status"
}

missing_baseline_lockfile() {
  test ! -f ../.bench-base/package-lock.json
}

build_revision() {
  local revision="${1:?Missing router checkout}"
  npm ci --prefix "$revision" --ignore-scripts --prefer-offline --no-audit --no-fund
  npm run build --prefix "$revision" -- --no-dts
}

main
