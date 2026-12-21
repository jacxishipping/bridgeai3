# Dashboard verification status

The previous contents of this file described a custom dashboard test harness and hundreds of test cases that are not present in the current repository checkout. Those counts, pass rates, suite paths, and test commands are withdrawn.

## What is configured

`apps/dashboard/package.json` currently provides `dev`, `typecheck`, `build`, and `preview` scripts. It does not provide `test`, `test:i18n`, or a test runner. There is no `apps/dashboard/src/tests/` directory. The dashboard CI check, where configured, should therefore be described as typecheck/build verification rather than dashboard behavioral-test coverage.

## Current status

Dashboard behavior is not covered by a repository-local automated dashboard test suite in this checkout. Use the following checks for the commands that do exist:

```bash
npm --prefix apps/dashboard run typecheck
npm --prefix apps/dashboard run build
```

The general Python test suite is under `tests/` and is independent of the dashboard. Add and run a dashboard test suite before publishing test counts or declaring behavioral readiness.
