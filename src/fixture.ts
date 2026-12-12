/**
 * Worker-side behaviour, attached to Playwright's built-in `context` fixture.
 *
 *   PYRITE_MODE unset    -> no-op; the suite runs exactly as without pyrite
 *   PYRITE_MODE=record   -> observe JSON exchanges, visible text, clicks and forms; write one file per test
 *   PYRITE_MODE=coverage -> collect V8 JS coverage of every page (Chromium); write one file per test
 *   PYRITE_MODE=mutate   -> inject one mutant per test run and count how often it fired. The mutant is
 *                           PYRITE_MUTANT_ID (isolated mode) or, in batch mode, the entry of schedule.json
 *                           for this test at this `--repeat-each` index; unscheduled repetitions are skipped.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserContext, Route, TestInfo } from "@playwright/test";
import { probeScript, recorderScript, saboteurScript } from "./inpage.js";
import { collectCoverage } from "./coverage.js";
import type { ClickObservation, Exchange, FormObservation, Mutant, TestRecording, TestRef, TextObservation } from "./model.js";
import { RECORDING_VERSION, testKey } from "./model.js";
import { applyPatch } from "./patch.js";
import { routeOf } from "./provenance.js";

const MAX_BODY_BYTES = 1_000_000;

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

function outDir(): string {
  const dir = process.env.PYRITE_DIR;
  if (!dir) throw new Error("pyrite: PYRITE_DIR is not set (run through the pyrite CLI)");
  return dir;
}

let cache: { mutants: Map<string, Mutant>; schedule: Record<string, string[]>; budgets: Record<string, number> } | undefined;
function readJson<T>(name: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(join(outDir(), name), "utf8")) as T;
  } catch {
    return fallback;
  }
}
function load() {
  if (cache) return cache;
  const mutants = readJson<Mutant[]>("mutants.json", []);
  return (cache = {
    mutants: new Map(mutants.map((m) => [m.id, m])),
    schedule: readJson<Record<string, string[]>>("schedule.json", {}),
    budgets: readJson<Record<string, number>>("budgets.json", {}),
  });
}

const keyOf = (testInfo: TestInfo) => testKey(testInfo.project.name, testInfo.file, testInfo.titlePath.slice(1));

/**
 * A mutant run may take at most 3x the test's baseline duration (and at least 5s more). A test that
 * hangs that much longer than usual has noticed something; waiting for the configured timeout
 * only makes the run slower. The verdict is reported separately as "caught by timeout".
 */
export function mutantTimeout(testInfo: TestInfo): number | undefined {
  const baseline = load().budgets[keyOf(testInfo)];
  return baseline === undefined ? undefined : Math.round(Math.max(baseline * 3, baseline + 5000));
}

/** The mutant this test run must carry, or null when the repetition has nothing scheduled. */
export function scheduledMutant(testInfo: TestInfo): Mutant | null {
  const { mutants, schedule } = load();
  const id =
    process.env.PYRITE_MUTANT_ID ??
    schedule[keyOf(testInfo)]?.[testInfo.repeatEachIndex];
  if (!id) return null;
  const m = mutants.get(id);
  if (!m) throw new Error(`pyrite: mutant ${id} not found in mutants.json`);
  return m;
}

export async function instrument(context: BrowserContext, testInfo: TestInfo): Promise<() => Promise<void>> {
  const mode = process.env.PYRITE_MODE;
  if (mode === "record") return record(context, testInfo);
  if (mode === "coverage") return collectCoverage(context, testInfo.testId, join(outDir(), "coverage", "browser"));
  if (mode === "mutate") {
    const mutant = scheduledMutant(testInfo);
    if (mutant) return mutate(mutant, context, testInfo);
  }
  return async () => {};
}

async function record(context: BrowserContext, testInfo: TestInfo): Promise<() => Promise<void>> {
  const finish = await startRecording(context, {
    id: testInfo.testId,
    file: testInfo.file,
    line: testInfo.line,
    title: testInfo.titlePath.slice(1).join(" > "),
    project: testInfo.project.name,
  });
  return async () => {
    const rec = await finish();
    const dir = join(outDir(), "recordings");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${safeName(testInfo.testId)}-${testInfo.retry}.json`), JSON.stringify(rec));
  };
}

/**
 * Observe a browser context: JSON exchanges, visible text, clicks and forms. Used by record mode
 * (one recording per test) and by the explorer agent (one recording per explored journey).
 */
export async function startRecording(context: BrowserContext, test: TestRef): Promise<() => Promise<TestRecording>> {
  const exchanges: Exchange[] = [];
  const texts: TextObservation[] = [];
  const clicks: ClickObservation[] = [];
  const forms: FormObservation[] = [];
  const pending: Promise<unknown>[] = [];
  const testId = test.id;

  await context.exposeBinding("__pyrite", (_source, kind: string, payload: any) => {
    if (kind === "texts") for (const t of payload as Omit<TextObservation, "testId">[]) texts.push({ testId, ...t });
    else if (kind === "click") clicks.push({ testId, ...payload });
    else if (kind === "form") forms.push({ testId, ...payload });
  });
  await context.addInitScript(recorderScript);

  context.on("response", (response) => {
    const req = response.request();
    // The browser's own clock: Node hears about the response tens of ms after the page has
    // already rendered it, which would break the "seen after the response" rule in provenance.
    const timing = req.timing();
    const at = timing.startTime > 0 && timing.responseStart >= 0 ? timing.startTime + timing.responseStart : Date.now() - 1000;
    const type = req.resourceType();
    if (type !== "fetch" && type !== "xhr") return;
    if (!(response.headers()["content-type"] ?? "").includes("json")) return;
    let page = "";
    try {
      page = routeOf(req.frame().url());
    } catch {
      /* service worker requests have no frame */
    }
    const exchange: Exchange = {
      testId,
      method: req.method(),
      url: response.url(),
      route: routeOf(response.url()),
      status: response.status(),
      body: null,
      page,
      at,
    };
    pending.push(
      response
        .body()
        .then((buf) => {
          if (buf.byteLength <= MAX_BODY_BYTES) exchange.body = JSON.parse(buf.toString("utf8"));
        })
        .catch(() => {
          // The body is gone when the page navigates right after the response (e.g. "place order").
          // Keep the exchange anyway: failure mutants only need the method and the route.
        })
        .finally(() => exchanges.push(exchange)),
    );
  });

  return async () => {
    // Collect text still queued in open pages, then wait for in-flight bodies.
    for (const page of context.pages()) {
      const left = await page
        .evaluate(() => (window as any).__pyriteDrain?.() as { texts: Omit<TextObservation, "testId">[]; forms: Omit<FormObservation, "testId">[] } | undefined)
        .catch(() => undefined);
      for (const t of left?.texts ?? []) texts.push({ testId, ...t });
      for (const f of left?.forms ?? []) forms.push({ testId, ...f });
    }
    await Promise.allSettled(pending);
    return { version: RECORDING_VERSION, test, exchanges, texts, clicks, forms };
  };
}

async function mutate(mutant: Mutant, context: BrowserContext, testInfo: TestInfo): Promise<() => Promise<void>> {
  let applied = 0;
  let visible = 0;

  if (mutant.network) {
    const { method, route, status, patches } = mutant.network;
    await context.route(
      (url) => routeOf(url.href) === route,
      async (r: Route) => {
        if (r.request().method() !== method) return r.fallback();
        if (status) {
          applied += 1;
          return r.fulfill({ status, contentType: "application/json", body: JSON.stringify({ error: "pyrite: injected failure" }) });
        }
        const response = await r.fetch();
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return r.fulfill({ response });
        }
        let changed = false;
        for (const p of patches ?? []) {
          const res = applyPatch(body, p);
          body = res.body;
          changed ||= res.changed;
        }
        if (changed) applied += 1;
        return r.fulfill({ response, json: body });
      },
    );
  }

  if (mutant.dom) {
    await context.exposeBinding("__pyriteApplied", () => {
      applied += 1;
    });
    await context.addInitScript(saboteurScript, mutant.dom);
  }

  let seenAt: number | undefined;
  if (mutant.probe) {
    await context.exposeBinding("__pyriteVisible", (_source, index: number) => {
      visible += 1;
      seenAt ??= index;
    });
    await context.addInitScript(probeScript, mutant.probe);
  }

  return async () => {
    const dir = join(outDir(), "applied");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${mutant.id}-${safeName(testInfo.testId)}-${testInfo.retry}.json`), JSON.stringify({ applied, visible, seenAt }));
  };
}
