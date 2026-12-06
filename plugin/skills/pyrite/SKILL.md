---
name: pyrite
description: Measure how many realistic bugs a Playwright suite would actually catch, using pyrite mutation testing. Use when asked whether E2E tests are good enough, to review AI-generated Playwright tests, to find weak or hollow assertions, to gate a PR on test quality, or to map what an app's E2E suite really covers.
argument-hint: "[optional: playwright args, e.g. --project chromium]"
---

# pyrite: mutation testing for Playwright

pyrite records a green Playwright run, works out which API fields reach which elements on screen, then injects realistic bugs into the running app (never into its source) and reruns only the tests that saw each target. A bug the suite lets through is a **survivor**; each survivor comes with the exact assertion that would have caught it.

Arguments from the user, if any: $ARGUMENTS

## Run it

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
