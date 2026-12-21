# Dashboard project notes

This file describes the dashboard that is present in this repository; it is not a product feature specification or a claim that every planned screen has been implemented.

## Current application

The dashboard is a React 18 and TypeScript application built with Vite in `apps/dashboard/`. Its package manifest currently declares React, React DOM, and Lucide React as runtime dependencies. Shared source is under `apps/dashboard/src/`, with views in `src/views/`, reusable components in `src/components/`, API helpers in `src/api.ts`, and the entry points in `src/main.tsx` and `src/App.tsx`.

## Available commands

Run these from the repository root:

```bash
npm --prefix apps/dashboard run dev
npm --prefix apps/dashboard run typecheck
npm --prefix apps/dashboard run build
npm --prefix apps/dashboard run preview
```

The package currently defines only `dev`, `typecheck`, `build`, and `preview`. There is no dashboard `test` script or `apps/dashboard/src/tests/` suite in this checkout. Python backend tests are maintained separately under the repository-root `tests/` directory and run with `pytest`.

## Verification boundary

A dashboard typecheck or build verifies compilation and bundling only; it does not establish the behavioral coverage described in older dashboard test-planning documents. Any new dashboard test runner or feature-level acceptance inventory should be added alongside its implementation and verified in CI before being described as available.
