---
name: verify-workbench
description: Drive apps/harness in Chromium and WebKit (desktop and touch) to verify shared workbench packages, CSS cascade isolation, theme parity, and touch focus invariants.
---

# Verify workbench

`apps/harness` mounts Workbench over in-memory adapters on two hosts.

- `/` mounts the plain CSS host and imports `@shaulavo/workbench/reset.css` over default `--wb-*` custom properties.
- `/tailwind.html` mounts the Tailwind v4 host with `@tailwindcss/vite` and imports `@shaulavo/workbench/layers.css`, `tailwindcss`, and `@shaulavo/workbench/tailwind.css`.

## Commands

```bash
bun run verify:browser look --doctor
bun run verify:browser look --engine webkit
bun run test:browser
```

Evidence (screenshots + `observed.json` + `summary.md`) is written to `<OS temp>/workbench-evidence/<stamp>-<verb>-<engine>/`. Read captured screenshots back before calling any visual change done.

## Feature map

See [features/README.md](features/README.md).
