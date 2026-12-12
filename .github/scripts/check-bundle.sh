#!/usr/bin/env bash
set -euo pipefail

directory=$(mktemp -d)
trap 'rm -rf "$directory"' EXIT
archive="$directory/plugins.tar.gz"
curl --fail --location --retry 2 --max-time 90 \
  https://codeload.github.com/cursor/plugins/tar.gz/c6a1d764ee9eb0308ee099e17c04e566c76128b9 \
  --output "$archive"
node scripts/generate.mjs --archive "$archive" --check
node scripts/generate.mjs --archive "$archive" --out "$directory/bundle"
node scripts/generate.mjs --archive "$archive" --out "$directory/bundle" --check
