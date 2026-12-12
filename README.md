# pyrite

**A multi-agent test automation system for web apps, black box and white box.** Point it at a running app. An explorer agent reverse-engineers its behaviour through a real browser, a test author writes a Playwright suite from what it found, pyrite injects realistic bugs into the running app to prove the suite catches them, and a coverage hunter reads the code the suite never executed and tests it too.

The agents never grade their own work. Every claim is measured by the engine: a test counts when Playwright runs it green, an assertion counts when its injected bug is killed, a coverage gap closes when V8 says the code ran.

[![ci](https://github.com/githubsouf/pyrite/actions/workflows/ci.yml/badge.svg)](https://github.com/githubsouf/pyrite/actions/workflows/ci.yml)

```bash
npm install -D github:githubsouf/pyrite   # builds on install; npm package pyrite-e2e coming
npx pyrite auto --url http://localhost:3000                                  # the whole team, from nothing but a URL
npx pyrite auto --url http://localhost:3000 --server "npm start" --src .     # + backend coverage, source-aware tests
npx pyrite run                                                               # mutation-test the suite you already have
```

## The pipeline

```
          running app (URL)                         application source (optional, --src)
                 |                                               |
  1  explore     |  explorer agent drives Chromium like a user;  |
     black box   |  pyrite's recorder captures every journey:    |
                 |  API responses, text on screen, clicks, forms |
                 v                                               |
     app map: which API field is rendered in which element, pages, forms, gaps
                 |
  2  author      test author writes the Playwright suite from journeys + app map,
                 runs it until it is green on the real app
                 |
  3  mutate      pyrite injects bugs into the running app (wrong totals, failed calls,
                 dead buttons, removed validation); assertion engineer kills the survivors,
                 each kill re-proven by pyrite
                 |                                               |
  4  cover       V8 coverage of browser code and Node backend <--+
     white box   coverage hunter reads what never ran and drives the app into it
                 |
                 v
     auto-report.md: journeys, tests, mutation score before/after, coverage before/after, app bugs
```

| Agent | Sees the app as | Job | Checked by |
|---|---|---|---|
| `explorer` | black box: a browser and a URL | walk every journey, positive and negative; infer business rules; spot what looks broken | the recordings pyrite captured |
| `test-author` | the journeys and the app map | a maintainable Playwright suite asserting what users see | Playwright: green on the real app |
| `assertion-engineer` | the mutation survivors | the assertion that catches each injected bug | pyrite: the mutant comes back `killed` |
| `coverage-hunter` | white box: coverage gaps and source | tests that reach the code no test executed | V8: the function is entered, the range ran |

Every agent writes tests only: none of them can modify the application, and none may skip, retry or loosen a test to get green. When the app itself is wrong (a 500, a total that does not add up, a rule it does not enforce), the agent reports a bug and keeps a test that asserts the correct behaviour, marked `test.fail` so the suite stays green while the bug stays documented.

## Why

A green Playwright suite tells you the tests passed, not that they would fail when the app breaks. Coverage alone does not help: a test that clicks through checkout and asserts `toBeVisible()` on the confirmation covers every line and catches almost nothing. This gets worse as agents write more of our tests: generated tests are green by construction, so "it passes" is no longer evidence of anything.

So pyrite measures from both sides. **Black box:** mutation testing of the running app proves the suite notices realistic bugs, without touching the app's source; the existing tools mutate source code, which rules out most end-to-end suites. **White box:** coverage of the same run shows the code no test reached at all, so no test there can catch anything.

## Mutation testing: what it finds

The repository includes a demo shop and two Playwright suites for the same journeys. Both are 100% green.

```
$ npx pyrite run -- --project weak
Recording a baseline run...
Baseline: 4 passed, 0 failing (excluded), 6.1s
Generated 22 mutants from 8 API responses, 111 text observations, 5 clicks.
Running 22 mutants in one Playwright run (4 tests x up to 21 repetitions)...
[ 1/22] survived    data.value       GET /api/orders/:id  .total: 54.45 -> 60.9
[ 2/22] survived    data.value       GET /api/products  [*].price: 49.5 -> 55.45
...
[13/22] killed      api.error        GET /api/orders/:id  responds 500
[19/22] killed      ui.dead-click    /  "Add to cart" (button[data-id="p1"]) does nothing when clicked
[22/22] survived    ui.no-validation /checkout  form #app > form accepts anything (drops email:required, email:type=email)

Mutation score 42.9%: 9 of 21 injected bugs caught; 1 inconclusive excluded
```

| Suite | Tests | Green | Mutants | Caught | Score |
|---|---:|---|---:|---:|---:|
| `weak` (the style test generators produce) | 4 | yes | 22 | 9 of 21 | 42.9% |
| `strong` (same journeys, real assertions) | 7 | yes | 23 | 22 of 22 | 100% |

The weak suite would ship a wrong price, a wrong cart total, a wrong order total, a wrong customer email, swapped product names and removed form validation, all while staying green. Every miss comes with the assertion that kills it:

```ts
// report.md, survivor: POST /api/cart/quote  .total: 54.45 -> 60.9
// visible at /cart in [data-testid="total"], showing "$54.45"
await expect(page.getByTestId('total')).toHaveText('$54.45');
```

Adding that one line and re-running `npx pyrite run --mutant 8defa171` turns the survivor into `killed`. That loop (measure, fix, prove) is what the bundled agents automate.

## How mutation testing works

```
1. record     run the suite once with an in-browser recorder:
              JSON responses (method, route, body, which page asked, when the browser got it),
              visible text per element (with timestamps), clicks, forms and their constraints
2. link       provenance: which response field is rendered in which element,
              only if it appears on the page that made the request, after the response arrived
3. generate   one mutant per rendered field, endpoint, clicked control and constrained form
4. run        all mutants in ONE Playwright run: test T is repeated N times and repetition i
              carries mutant i, each in its own browser context, in parallel across workers
5. judge      per mutant: killed / survived / no-effect / not-applied / error
```

| Operator | Bug it simulates | How |
|---|---|---|
| `data.value` | a rendered number is wrong (calculation, rounding, currency) | response rewritten via `route.fetch()` + `fulfill` |
| `data.text` | a rendered string is wrong | same |
| `data.swap` | two items get each other's field: the right values on the wrong items | same |
| `api.error` | an endpoint the page uses returns 500 | `route.fulfill` |
| `api.empty` | a rendered list comes back empty | response rewritten |
| `ui.dead-click` | a clicked control has lost its handler | capture-phase listener swallows the events |
| `ui.no-validation` | native form constraints are removed | attributes stripped, `noValidate` set |

Each mutant only runs against the tests that observed its target, so a suite of hundreds of tests does not mean hundreds of runs per mutant.

## Why you can trust the score

Mutation testing is only useful if a "survivor" really is a bug your suite misses. pyrite is built to avoid the usual false alarms:

- **Causal provenance.** A price on the product list does not "explain" the same price in a later cart response. A value is linked to an element only if it shows up on the page that made the request, after the browser received the response (browser clock, not the test runner's).
- **Proof by experiment.** Every data mutant carries a probe. If the wrong value never appears on screen, the mutant is `no-effect` and excluded: no UI test could have caught it. When several fields show the same value ($49.50 as price, line total and subtotal), the probe sees which element actually changed, and that element becomes the evidence.
- **Applied or it did not happen.** A mutant whose target was never reached in the mutant run is `not-applied`, never counted as caught.
- **Conservative timeouts.** A mutant run may take 3x the test's baseline time (at least +5s). A test that hangs that much longer has noticed something; it is reported separately as caught by timeout.
- **Red baselines are excluded**, and listed.

Score = caught / (caught + missed). Inconclusive mutants are reported, never scored.

The project tests itself this way in CI: the strong demo suite must score 100% and the weak one must stay exposed, so a false kill or a false miss breaks the build.

## Reverse-engineered app map

Every run also writes `.pyrite/app-map.md`, a model of your application built only from what the suite did:

| Field | Example | Page | Element | Evidence |
|---|---|---|---|---|
| `POST /api/cart/quote .lines[*].lineTotal` | 49.50 | `/cart` | `[data-testid="line-p1"] > td:nth-of-type(4)` | confirmed |
| `POST /api/cart/quote .subtotal` | 49.50 | `/cart` | `[data-testid="subtotal"]` | confirmed |
| `GET /api/orders/:id .status` | confirmed | `/order/:id` | `#app > h1` | coincidental: changing it changed nothing on screen |

It also lists the API surface with response shapes, pages, the controls tests click, forms and their constraints, and the gaps worth a test (endpoints whose errors are never exercised, forms without a negative test, responses nobody can assert on).

## White box: coverage of the E2E run

```bash
npx pyrite coverage -- --project chromium
npx pyrite coverage --server "npm start" --ready http://localhost:3000 --src . -- --project chromium
```

Browser code is measured per test with V8 (Chromium). With `--server`, pyrite starts your Node backend itself under `NODE_V8_COVERAGE` and stops it cleanly so V8 flushes its data, on every OS and through `npm` wrappers. On the demo shop, the weak suite reaches 74% of the front end and 91% of the server; the report names what it never ran:

```
| browser | http://localhost:4173/app.js | 74.3% | 18/22 | (anonymous):4, (anonymous):14, (anonymous):28, checkoutPage:91 |
| server  | server.mjs                   | 90.9% |   8/8 | -                                                               |
```

`checkoutPage` is never entered: no weak test reaches checkout, so no weak test can catch a checkout bug. Line 14 is the branch for adding the same product twice. Those are the coverage hunter's first targets.

## The agents, two ways

**Headless (`pyrite auto`)** runs the four agents on the Claude API, for CI and nightly runs. Credentials: `ant auth login`, or `ANTHROPIC_API_KEY`. A shared `--budget` (default $5) caps the spend of the whole run; each agent has a turn cap; old browser observations are cleared server-side so long explorations stay small. The explorer never leaves the app's origin and refuses destructive controls (delete, sign out, pay) unless `--allow-destructive`: point it at a test environment, never production.

```
pyrite auto --url <url> [options]
  --phases <list>       subset of explore,author,mutate,cover (default: all)
  --budget <usd>        stop calling the model after this spend (default 5)
  --model <id>          default claude-opus-5-5
  --server "<cmd>"      start the backend (enables server coverage)
  --src <dir>           application source, so the coverage hunter can read server code
  --hint "<text>"       notes for the explorer: test credentials, areas to focus on
  --storage-state <f>   Playwright storage state of a logged-in session
  --allow-destructive   disposable environments only
  --headed              watch the explorer's browser
  --out <dir>           default .pyrite-auto
```

**Interactive (Claude Code plugin)**: the same roles as subagents, checked by the engine instead of trusted:

| Agent | Job | Done when |
|---|---|---|
| `qa-lead` | runs the loop, triages survivors by risk (money and access first), delegates, reports before/after | a fresh `pyrite run` shows the new score |
| `assertion-engineer` | adds the smallest user-facing assertion per survivor | `pyrite run --mutant <id>` prints `killed` and the suite is green |
| `journey-planner` | turns app-map gaps into test plans (error paths, negative tests, full journeys), each naming the mutants it should kill | its mutants are killed |
| `explorer` | reverse-engineers the running app as a black box: journeys, locators, business rules, what looks broken | the journeys replay in a browser |
| `coverage-hunter` | tests the functions and branches the suite never executed | a new `pyrite coverage` run shows them executed |

Hard rules for all of them: never edit application code, never weaken or delete an assertion, never add skips or retries, never count an inconclusive mutant as a win. It pairs with Playwright's own planner and generator agents: they write tests, pyrite decides whether those tests are worth keeping.

```
/plugin marketplace add githubsouf/pyrite
/plugin install pyrite@pyrite
```

## Usage

```
pyrite run [options] [-- <playwright test args>]
  --min-score <n>       exit 1 when the mutation score is below n (CI gate)
  --operators <list>    subset of data.value,data.text,data.swap,api.error,api.empty,ui.dead-click,ui.no-validation
  --mutant <id>         run only this mutant (repeatable)
  --max-mutants <n>     cap the number of mutants
  --isolated            one Playwright run per mutant (serial suites, shared global state)
  --no-zero-touch       tests import { test } from "pyrite-e2e/test" themselves
  --out <dir>           default .pyrite
pyrite map              print the app map from the last run
pyrite report           print the last report (--format text|md|json)
pyrite coverage [--server "<cmd>" --ready <url> --src <dir> --origin <url>] [-- <playwright args>]
pyrite auto --url <url> [options]      see "The agents, two ways"
```

**Zero-touch:** while pyrite runs, `@playwright/test` imports from your own files resolve to `pyrite-e2e/test`, a drop-in that adds the recorder and the mutants to Playwright's `context` fixture (Node `module.registerHooks`). Outside pyrite nothing changes. To opt in explicitly instead: `import { test, expect } from "pyrite-e2e/test"` and pass `--no-zero-touch`.

**CI:**

```yaml
- run: npx playwright install --with-deps chromium
- run: npx pyrite run --min-score 80 -- --project chromium
```

## How it compares

| Tool | Breaks | Needs app source | Tells you the missing assertion |
|---|---|---|---|
| Stryker, mizchi/mutator | source code, rebuilt per mutant | yes | no |
| playwright-mutation-gate | your own assertion (inverted) | no | no (marks hollow assertions) |
| AI test-review skills | nothing; reads the test | no | sometimes, unverified |
| **pyrite** | the running app: data, failures, controls, validation | **no** | **yes, proven by re-running** |

## Limitations

- Data mutants cover JSON over `fetch`/XHR. Server-rendered HTML, GraphQL-specific shapes, WebSockets and SSE are not mutated yet; `api.error` and the UI operators still apply.
- Tests that create their own contexts with `browser.newContext()` are not instrumented; the `page` and `context` fixtures are.
- Batch mode repeats tests with `--repeat-each`; suites using `test.describe.serial` or shared global state should use `--isolated`.
- Developed and tested on Chromium. Requires Node >= 22.15 and `@playwright/test` >= 1.56.
- A survivor is a bug your suite misses, which is not always a bug you care about. Treat the report as a review queue, not a verdict.
- The agents are language models: two `pyrite auto` runs explore differently and write different tests. The numbers in the report are measured, but review the generated suite before you adopt it.
- Coverage: browser code needs Chromium; server coverage covers Node backends that pyrite starts with `--server`. Other runtimes are black box only.

## Roadmap

- coverage-guided mutants: inject bugs where the coverage hunter found untested code
- Python and Java backends in the white-box phase
- HTML responses and GraphQL field-level mutants
- `--changed` mode: only mutants whose targets a PR touched
- data-flow mutants across steps (the cart total vs. the amount charged)
- an HTML report with screenshots of each survivor
- Firefox and WebKit verification

## Development

```bash
npm ci
npx playwright install chromium
npm test              # unit tests (engine, agent loop, guards, coverage math)
npm run test:e2e      # the whole auto pipeline on the demo shop, with a scripted model: real browser, real runs, no API cost
npm run demo:weak     # the 42.9% run above
npm run demo:strong   # the 100% run
```

MIT License. Part of [Project Hephaestus](https://github.com/githubsouf).
