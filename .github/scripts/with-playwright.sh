#!/usr/bin/env bash
set -euo pipefail

# Keep the image and the installed Playwright CLI on the same release.
image=mcr.microsoft.com/playwright:v1.64.1-noble@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f
version=$(bun -p 'require("playwright/package.json").version')
if [[ "$image" != *":v$version-noble@"* ]]; then
  echo "::error::Update the Playwright image tag and digest to match Playwright $version."
  exit 1
fi

# The pack check validates the fixtures' absolute path and deletes them on exit.
# Mount their private parent so the directory itself can be removed.
fixtures=()
if [[ -n ${WORKBENCH_PACK_TMP:-} ]]; then
  fixtures+=(--volume "$WORKBENCH_PACK_TMP:$WORKBENCH_PACK_TMP")
fi

exec docker run --rm --init --network none --shm-size=2g \
  --user "$(id -u):$(id -g)" --env HOME=/tmp --env CI \
  --volume "$(command -v bun):/usr/local/bin/bun:ro" \
  --volume "$(command -v node):/usr/local/bin/node:ro" \
  --volume "$PWD:$PWD" --workdir "$PWD" \
  "${fixtures[@]}" "$image" "$@"
