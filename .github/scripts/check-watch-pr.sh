#!/usr/bin/env bash
set -euo pipefail

directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
cp -R harness/pstack/pi/skills/poteto-mode/scripts "$directory/watch-pr-tools"
cd "$directory/watch-pr-tools"
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run test
