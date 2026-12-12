#!/usr/bin/env bash
set -euo pipefail

directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
archive="$directory/plugins.tar.gz"
commit=c6a1d764ee9eb0308ee099e17c04e566c76128b9
curl --fail --location --retry 2 --max-time 90 \
  "https://codeload.github.com/cursor/plugins/tar.gz/$commit" \
  --output "$archive"
node scripts/generate-pstack-harness-trees.mjs --archive "$archive" --check
node scripts/generate-pstack-harness-trees.mjs --archive "$archive" --out "$directory/pi"
node scripts/generate-pstack-harness-trees.mjs --archive "$archive" --out "$directory/pi" --check
tar -xOf "$archive" "plugins-$commit/harness/pstack/claude-code/docs/harness/claude-code.md" |
  node scripts/check-pstack-docs.mjs
