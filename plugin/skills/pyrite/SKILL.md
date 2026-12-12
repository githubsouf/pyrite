---
name: pyrite
description: Test a web app end to end with pyrite, black box and white box. Reverse-engineer the app from the running UI, generate a Playwright suite, measure how many realistic bugs it catches (mutation testing) and which code it never executes (coverage). Use when asked to test an app with no tests, whether E2E tests are good enough, to review AI-generated Playwright tests, to find weak assertions or untested code, or to gate a PR on test quality.
argument-hint: "[optional: playwright args, e.g. --project chromium]"
---

# pyrite: black-box and white-box E2E testing for Playwright

pyrite records a green Playwright run, works out which API fields reach which elements on screen, then injects realistic bugs into the running app (never into its source) and reruns only the tests that saw each target. A bug the suite lets through is a **survivor**; each survivor comes with the exact assertion that would have caught it.

Arguments from the user, if any: $ARGUMENTS

## The whole pipeline, unattended

```bash
npx pyrite auto --url http://localhost:3000                              # explore -> author -> mutate -> cover
npx pyrite auto --url http://localhost:3000 --server "npm start" --src .  # + backend coverage and source-aware tests
npx pyrite auto --url ... --phases explore                               # only reverse-engineer the app
```

It runs four agents on the Claude API (credentials: `ant auth login`, or `ANTHROPIC_API_KEY`), capped by `--budget` (default $5). Output in `.pyrite-auto/`: `auto-report.md` (read first), `suite/` (the generated Playwright project), `app-map.md`, `journeys.json`, `mutation-report.md`, `coverage-run/coverage.md`. Explore a test environment, never production; destructive controls are refused unless `--allow-destructive`.

## White box: what code did the suite never run?

```bash
npx pyrite coverage -- <playwright args>                                              # browser code (Chromium)
npx pyrite coverage --server "npm start" --ready http://localhost:3000 --src . -- ...  # + Node backend
```

Writes `coverage.md` and `coverage.json`: per file, line and function coverage, the functions no test ever entered and the line ranges that never ran.

## Mutation testing

```bash
npx pyrite run -- <playwright test args>      # e.g. -- --project chromium --config e2e/playwright.config.ts
npx pyrite run --min-score 80 -- ...           # CI gate: exit 1 below 80%
npx pyrite run --mutant <id> -- ...            # re-check one mutant after a fix
npx pyrite map                                 # print the app map from the last recording
```

Requirements: Node >= 22.15 and `@playwright/test` in the project. The baseline must be green; red tests are excluded and listed. No test changes are needed: pyrite redirects `@playwright/test` imports while it runs. If the project already imports `pyrite-e2e/test`, add `--no-zero-touch`. Suites with `test.describe.serial` or shared global state need `--isolated` (one Playwright run per mutant).

Outputs, in `.pyrite/` (or `--out`): `report.md` (read this first), `app-map.md`, `report.json`, `mutants.json`, `recording.json`.

## Read the verdicts correctly

| Verdict | Meaning | Counts in the score |
|---|---|---|
| killed | a selected test went red while the bug was active | yes, as caught |
| timeout | caught, but only because a test hung (slow to notice) | yes, as caught |
| survived | the bug fired, reached the screen, and every test stayed green | yes, as missed |
| no-effect | the bug fired but the wrong value never reached the screen; no UI test could catch it | no |
| not-applied | the target was not reached in the mutant run; proves nothing | no |
| error | the run produced no result | no |

Score = caught / (caught + missed). Never present no-effect, not-applied or error as caught.

## Operators

| Operator | Bug it simulates |
|---|---|
| data.value | a rendered number is wrong (calculation or rounding bug) |
| data.text | a rendered string is wrong |
| data.swap | two items get each other's field: right values, wrong items |
| api.error | an endpoint the page uses returns 500 |
| api.empty | a rendered list comes back empty |
| ui.dead-click | a control the tests click does nothing |
| ui.no-validation | a form's native constraints are removed |

## Fixing survivors: rules

1. Assert what the user sees, at the step where it appears: exact text or value, count, URL. `toBeVisible()` alone rarely kills anything.
2. Start from the suggested assertion in `report.md`, then prefer `getByRole`, `getByLabel` and `getByTestId` over CSS paths.
3. Dynamic values (ids, timestamps) get a pattern, not a literal. Literals are fine only when the test controls the data.
4. Never edit application code, delete or weaken an assertion, or add `skip`, `fixme`, retries or longer timeouts to make anything pass.
5. Prove every fix: `npx pyrite run --mutant <id>` must report `killed`, and the normal suite must stay green.
6. If a survivor looks like intended behaviour (the change is not a bug for this app), say so and leave it; do not write a test that pins accidental behaviour.

## Where the agents fit

- `qa-lead` runs the loop end to end and reports the score before and after.
- `assertion-engineer` kills survivors one by one, each proven with `--mutant`.
- `journey-planner` turns `app-map.md` gaps into test plans (untested error paths, missing negative tests, whole user journeys).
- `explorer` reverse-engineers the running app as a black box: journeys, locators, inferred business rules, what looks broken.
- `coverage-hunter` is the white box: tests for the functions and branches the suite never executed, proven by a new coverage run.
