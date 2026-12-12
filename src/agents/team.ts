/**
 * The agent team: what each role knows (system prompt) and what it can touch (tools).
 *
 *   explorer             black box: walks the running app like a user, records every journey
 *   test-author          writes a Playwright suite for those journeys, runs it until it is green
 *   assertion-engineer   kills mutation survivors: adds the assertion a user would care about
 *   coverage-hunter      white box: reads coverage gaps (and source when given), tests what never ran
 *
 * Every agent is checked by the engine instead of trusted: a test counts when Playwright runs it
 * green, an assertion counts when pyrite says its mutant is killed, a gap closes when coverage moves.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CoverageSummary } from "../coverage.js";
import type { Report, TestResult } from "../model.js";
import { suggestion } from "../report.js";
import type { AgentTool } from "./llm.js";
import { describeSnapshot, type ExploreBrowser, type Journey } from "./browser.js";

// ---------------------------------------------------------------- prompts

const SHARED_RULES = `Hard rules:
- Never modify the application. You only write tests.
- Never weaken a test to make it pass: no skips, no retries, no longer timeouts, no deleted assertions.
- When the app itself behaves wrongly (a 500, a crash, a wrong total, a rule it does not enforce), call report_bug, then keep a test that asserts the CORRECT behaviour and mark it with test.fail(true, 'pyrite bug: <title>') so the suite stays green while the bug is documented.
- Use stable user-facing locators: getByRole with name, getByLabel, getByTestId, then CSS. Dynamic values (ids, dates, generated numbers) get a regex, never a literal.`;

export const PROMPTS = {
  explorer: `You are pyrite's explorer: a senior exploratory tester doing behavioral reverse engineering of a web app you have never seen, through a real browser. Nothing is known about it except its URL.

Goal: discover what the app does and record each user journey, so other agents can turn them into tests. Work like this:
1. start_journey on the home page, observe, and map the main areas (navigation, lists, detail pages, forms, flows with several steps).
2. Walk each important journey end to end in its own start_journey call: name it after what the user achieves ("buy one product", "search with no results", "submit the contact form empty"). Include at least one negative journey per form (empty, invalid, boundary values) and one error path when you can trigger one.
3. Note what the app shows after each step: the tools record it for you, together with a ready-to-use locator for every element you touched.
4. Stop when the main journeys are covered or the budget is near. End with a short summary: the journeys, the business rules you inferred (prices, validations, limits), and anything that looked broken.

Be efficient: act on refs from the latest observation, do not re-observe after an action (actions already return the new page). Never try to leave the app's origin. Destructive controls are refused unless the run allows them.`,

  testAuthor: `You are pyrite's test author. Another agent explored a web app as a black box and recorded journeys; you turn them into a maintainable Playwright Test suite in TypeScript.

How to work:
1. read_journeys and read_app_map first. The app map lists the API surface, the data each response puts on screen (with the element), the pages, the forms and their constraints, and the gaps worth a test.
2. Write one spec file per area (e.g. catalog.spec.ts, checkout.spec.ts). Use \`import { test, expect } from '@playwright/test'\`, relative URLs (baseURL is set), and the locators recorded in the journeys.
3. Assert what a user would notice: exact rendered values (prices, totals, names, counts), the URL after navigation, the confirmation content, validation messages. An assertion that only checks visibility catches almost nothing; the suite will be mutation-tested next.
4. Cover negative paths: invalid and empty form input, and for each important API endpoint a test that makes it fail with page.route() and asserts what the user sees.
5. run_tests until every test is green against the real app. A failing test is either your mistake (fix it) or an app bug (report_bug, then test.fail as the rules say).

${SHARED_RULES}

Finish with a short summary of the files and what they cover.`,

  assertionEngineer: `You are pyrite's assertion engineer. The suite was mutation-tested: pyrite injected realistic bugs into the running app (a wrong value from the API, a failed request, a dead button, removed validation) and some of them survived, meaning every test stayed green while the bug was on screen.

For each survivor from list_survivors:
1. Read the evidence: the simulated bug, the page and element where the value shows, the tests that saw it, and the suggested assertion.
2. Open the test and add the assertion at the step right after the data is rendered on that page. Scope to the right item when there are several (a swapped field otherwise survives). For ui.dead-click assert the outcome of the click; for ui.no-validation add a negative test; for api.error with nothing to assert, add a test that fails the endpoint with page.route().
3. run_tests (the real app is unchanged, so the new assertion must hold), then run_mutants with the ids you addressed: each must come back killed. If one still survives, find out why and retry, at most twice.
4. If a survivor is not a bug for this app (the value is legitimately variable), leave it and say so in one line.

${SHARED_RULES}

Finish with: id, verdict after your change, file of the assertion.`,

  coverageHunter: `You are pyrite's coverage hunter: the white-box half of the test team. The suite was run with V8 coverage on the browser code (and on the Node backend when pyrite started it). read_coverage lists, per file, the functions no test ever entered and the line ranges that never ran.

How to work:
1. read_coverage, then read_source around the biggest gaps and the uncovered functions. Work out what user action or input would make that code run: a branch for a second item, an error handler, a validation path, a quantity change, a timeout, an empty state.
2. Write new tests (or extend existing ones) that drive the app through the UI into that code, asserting what the user sees there. A test that merely executes code without asserting its effect does not count.
3. run_tests until green, then measure_coverage to prove the gap closed. Prioritise by risk: money, access control, data loss, error handling, then the rest.
4. Some code is unreachable from the UI (dead code, admin-only, unused exports): say so instead of forcing it.

${SHARED_RULES}

Finish with coverage before and after, and the gaps you left with a reason.`,
};

// ---------------------------------------------------------------- tools

const tool = (t: AgentTool) => t;

export function explorerTools(browser: ExploreBrowser): AgentTool[] {
  const snap = async (p: Promise<unknown>) => describeSnapshot((await p) as Parameters<typeof describeSnapshot>[0]);
  return [
    tool({
      name: "start_journey",
      description: "Start a new user journey in a fresh browser session (clean cookies and storage) at the given path. Ends the previous journey. Returns the page.",
      input_schema: {
        type: "object",
        properties: {
          name: { type: "string", description: "What the user achieves, e.g. 'buy one product'" },
          goal: { type: "string", description: "One sentence: the expected outcome a test should check" },
          path: { type: "string", description: "Start path, default /" },
        },
        required: ["name", "goal"],
      },
      run: (i) => snap(browser.startJourney(String(i.name), String(i.goal), i.path ? String(i.path) : "/")),
    }),
    tool({
      name: "observe",
      description: "Describe the current page: URL, headings, visible text and interactive elements with refs (e1, e2...).",
      input_schema: { type: "object", properties: {} },
      run: () => snap(browser.snapshot()),
    }),
    tool({
      name: "click",
      description: "Click the element with this ref. Returns the page after the click.",
      input_schema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
      run: (i) => snap(browser.click(String(i.ref))),
    }),
    tool({
      name: "fill",
      description: "Type a value into the input with this ref (replaces its content). Returns the page after.",
      input_schema: { type: "object", properties: { ref: { type: "string" }, value: { type: "string" } }, required: ["ref", "value"] },
      run: (i) => snap(browser.fill(String(i.ref), String(i.value))),
    }),
    tool({
      name: "select",
      description: "Choose an option (by value or label) in the select with this ref.",
      input_schema: { type: "object", properties: { ref: { type: "string" }, value: { type: "string" } }, required: ["ref", "value"] },
      run: (i) => snap(browser.select(String(i.ref), String(i.value))),
    }),
    tool({
      name: "press",
      description: "Press a key on the focused element, e.g. Enter, Tab, Escape.",
      input_schema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
      run: (i) => snap(browser.press(String(i.key))),
    }),
    tool({
      name: "goto",
      description: "Navigate to a path inside the app, e.g. /cart.",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      run: (i) => snap(browser.goto(String(i.path))),
    }),
    tool({
      name: "back",
      description: "Browser back button.",
      input_schema: { type: "object", properties: {} },
      run: () => snap(browser.back()),
    }),
  ];
}

/** Journeys as the test author reads them: steps with locators and what the page showed, no raw recording. */
export function journeysForAgents(journeys: Journey[]): string {
  return JSON.stringify(
    journeys.map((j) => ({ name: j.name, goal: j.goal, steps: j.steps, problems: j.problems })),
    null,
    1,
  );
}

export interface Bug {
  title: string;
  details: string;
  by: string;
}

/** The generated suite on disk and how to run it. */
export interface SuiteContext {
  suiteDir: string;
  testsDir: string;
  /** Runs Playwright on the suite (optionally a subset of files) and returns per-test results. */
  runTests(files?: string[]): Promise<{ results: TestResult[]; output: string }>;
  bugs: Bug[];
}

export function safeTestPath(testsDir: string, file: string): string {
  if (!/^[\w./-]+\.spec\.ts$/.test(file)) throw new Error(`test files must be named like area.spec.ts (got "${file}")`);
  const target = resolve(testsDir, file);
  const rel = relative(testsDir, target);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error("path escapes the tests directory");
  return target;
}

export function summarizeRun(results: TestResult[], output: string): string {
  if (!results.length) return `No test ran. Playwright output:\n${output.slice(-3000)}`;
  const passed = results.filter((r) => r.status === r.expectedStatus).length;
  const lines = [`${passed}/${results.length} as expected`];
  for (const r of results) {
    if (r.status === r.expectedStatus) continue;
    lines.push(`FAIL ${relative(process.cwd(), r.file).replace(/\\/g, "/")}:${r.errorLine ?? r.line} ${r.title}\n  ${(r.error ?? r.status).split("\n").slice(0, 6).join("\n  ")}`);
  }
  return lines.join("\n");
}

export function suiteTools(ctx: SuiteContext, agent: string): AgentTool[] {
  return [
    tool({
      name: "list_tests",
      description: "List the spec files of the generated suite with their size.",
      input_schema: { type: "object", properties: {} },
      run: async () => {
        if (!existsSync(ctx.testsDir)) return "(no tests yet)";
        const files = readdirSync(ctx.testsDir, { recursive: true }).map(String).filter((f) => f.endsWith(".spec.ts"));
        return files.map((f) => `${f.replace(/\\/g, "/")} (${readFileSync(join(ctx.testsDir, f), "utf8").split("\n").length} lines)`).join("\n") || "(no tests yet)";
      },
    }),
    tool({
      name: "read_test",
      description: "Read a spec file of the generated suite.",
      input_schema: { type: "object", properties: { file: { type: "string", description: "e.g. checkout.spec.ts" } }, required: ["file"] },
      run: async (i) => readFileSync(safeTestPath(ctx.testsDir, String(i.file)), "utf8"),
    }),
    tool({
      name: "write_test",
      description: "Create or replace a spec file in the generated suite (full file contents, TypeScript, Playwright Test).",
      input_schema: {
        type: "object",
        properties: { file: { type: "string", description: "e.g. checkout.spec.ts" }, contents: { type: "string" } },
        required: ["file", "contents"],
      },
      run: async (i) => {
        const target = safeTestPath(ctx.testsDir, String(i.file));
        mkdirSync(join(target, ".."), { recursive: true });
        writeFileSync(target, String(i.contents));
        return `wrote ${i.file}`;
      },
    }),
    tool({
      name: "run_tests",
      description: "Run the generated suite against the real app (all files, or the ones given). Returns failures with their first error lines.",
      input_schema: { type: "object", properties: { files: { type: "array", items: { type: "string" } } } },
      run: async (i) => {
        const files = (i.files as string[] | undefined)?.map((f) => safeTestPath(ctx.testsDir, f));
        const r = await ctx.runTests(files);
        return summarizeRun(r.results, r.output);
      },
    }),
    tool({
      name: "report_bug",
      description: "Report a defect in the application itself (not in a test): what is wrong, how to reproduce it, expected vs actual.",
      input_schema: { type: "object", properties: { title: { type: "string" }, details: { type: "string" } }, required: ["title", "details"] },
      run: async (i) => {
        ctx.bugs.push({ title: String(i.title), details: String(i.details), by: agent });
        return "recorded";
      },
    }),
  ];
}

export function knowledgeTools(read: { appMap: () => string; journeys: () => string }): AgentTool[] {
  return [
    tool({
      name: "read_app_map",
      description: "The reverse-engineered app map: API surface, data shown on screen and where, pages, forms, gaps.",
      input_schema: { type: "object", properties: {} },
      run: async () => read.appMap(),
    }),
    tool({
      name: "read_journeys",
      description: "The journeys the explorer walked: steps with ready-made locators, what each page showed after the step, problems seen.",
      input_schema: { type: "object", properties: {} },
      run: async () => read.journeys(),
    }),
  ];
}

export function mutationTools(o: { report: () => Report | undefined; runMutants: (ids: string[]) => Promise<Report> }): AgentTool[] {
  return [
    tool({
      name: "list_survivors",
      description: "Bugs pyrite injected that the suite did not catch, with evidence and a suggested assertion.",
      input_schema: { type: "object", properties: {} },
      run: async () => {
        const r = o.report();
        if (!r) return "no mutation report yet";
        const survivors = r.results.filter((x) => x.verdict === "survived");
        if (!survivors.length) return `No survivors. Score ${r.score}%.`;
        return survivors
          .map((s) =>
            [
              `## ${s.mutant.id}  ${s.mutant.operator}  ${s.mutant.title}`,
              `bug: ${s.mutant.bug}`,
              s.mutant.evidence ? `shown on ${s.mutant.evidence.page} in ${s.mutant.evidence.element.selector}: "${s.mutant.evidence.text}"` : "",
              `suggested:\n${suggestion(s.mutant)}`,
            ]
              .filter(Boolean)
              .join("\n"),
          )
          .join("\n\n");
      },
    }),
    tool({
      name: "run_mutants",
      description: "Re-run pyrite for these mutant ids only (records the suite again first). Returns the verdict per id.",
      input_schema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
      run: async (i) => {
        const r = await o.runMutants(i.ids as string[]);
        const got = r.results.map((x) => `${x.mutant.id} ${x.verdict}${x.detail ? ` (${x.detail})` : ""}`);
        const missing = (i.ids as string[]).filter((id) => !r.results.some((x) => x.mutant.id === id));
        return [...got, ...missing.map((id) => `${id} not generated: the suite no longer reaches its target`)].join("\n");
      },
    }),
  ];
}

export function coverageTools(o: { summary: () => CoverageSummary | undefined; measure: () => Promise<CoverageSummary>; src?: string }): AgentTool[] {
  const gaps = (s: CoverageSummary) =>
    [
      `Lines ${s.lines.pct}% (${s.lines.covered}/${s.lines.total}), functions ${s.functions.pct}% (${s.functions.covered}/${s.functions.total})`,
      ...s.files.map(
        (f) =>
          `\n## ${f.side} ${f.file}  lines ${f.lines.covered}/${f.lines.total}, functions ${f.functions.covered}/${f.functions.total}\n` +
          `never entered: ${f.uncoveredFunctions.map((u) => `${u.name}@${u.line}`).join(", ") || "-"}\n` +
          `never ran (lines): ${f.uncoveredRanges.slice(0, 12).map((r) => (r.from === r.to ? `${r.from}` : `${r.from}-${r.to}`)).join(", ") || "-"}`,
      ),
    ].join("\n");
  return [
    tool({
      name: "read_coverage",
      description: "Coverage of the suite: per file, functions never entered and line ranges never run.",
      input_schema: { type: "object", properties: {} },
      run: async () => {
        const s = o.summary();
        return s ? gaps(s) : "no coverage measured yet";
      },
    }),
    tool({
      name: "measure_coverage",
      description: "Run the whole suite again with coverage and return the new numbers and gaps.",
      input_schema: { type: "object", properties: {} },
      run: async () => gaps(await o.measure()),
    }),
    tool({
      name: "read_source",
      description: "Read application source with line numbers: a browser script URL from read_coverage, or a server file path relative to the source root.",
      input_schema: {
        type: "object",
        properties: { file: { type: "string" }, from: { type: "integer" }, to: { type: "integer" } },
        required: ["file"],
      },
      run: async (i) => {
        const file = String(i.file);
        let text: string;
        if (/^https?:\/\//.test(file)) {
          const known = o.summary()?.files.some((f) => f.file === file);
          if (!known) throw new Error("only scripts listed by read_coverage can be fetched");
          text = await (await fetch(file)).text();
        } else {
          if (!o.src) throw new Error("no source root: run pyrite with --src to read server code");
          const target = resolve(o.src, file);
          const rel = relative(o.src, target);
          if (rel.startsWith("..") || isAbsolute(rel) || /node_modules|(^|[\\/])\.env/.test(rel)) throw new Error("path not allowed");
          text = readFileSync(target, "utf8");
        }
        const all = text.split("\n");
        const from = Math.max(1, Number(i.from ?? 1));
        const to = Math.min(all.length, Number(i.to ?? from + 199));
        return all.slice(from - 1, to).map((l, k) => `${String(from + k).padStart(5)}  ${l}`).join("\n");
      },
    }),
  ];
}
