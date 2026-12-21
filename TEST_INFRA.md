# Dashboard verification notes

The dashboard lives in `apps/dashboard/`. This document records the verification infrastructure present in the repository, rather than a proposed test design.

## Available checks

`apps/dashboard/package.json` defines:

- `npm --prefix apps/dashboard run typecheck` — TypeScript compiler check.
- `npm --prefix apps/dashboard run build` — TypeScript project build followed by Vite production bundling.
- `npm --prefix apps/dashboard run dev` and `run preview` — development and preview servers.

There is no dashboard `test` or `test:*` package script, no `apps/dashboard/src/tests/` directory, and no dashboard test runner configured in the package manifest. The repository's Python tests are separate, under the root `tests/` directory, and run with `pytest`.

## Reporting rule

Do not report dashboard test counts, pass rates, feature-by-feature suites, or E2E coverage unless those tests and commands exist in the checked-out repository and have actually been run. Typecheck and build results are compilation/build checks, not substitutes for behavioral tests.
