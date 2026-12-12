/**
 * Orchestration: baseline recording -> mutants -> one targeted Playwright run per mutant -> verdicts.
 *
 * Verdicts are conservative on purpose:
 *   killed       a selected test failed while the mutant was active
 *   timeout      killed, but only through timeouts (slow to notice; reported separately)
 *   survived     the mutant fired and every selected test stayed green
 *   not-applied  the mutant never fired, so the run proves nothing (never counted as killed)
 *   error        the run itself did not produce results
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Mutant, MutantResult, Operator, Recording, Report, TestRecording, TestResult, Verdict } from "./model.js";
import { RECORDING_VERSION } from "./model.js";
import { generate } from "./operators.js";

const DIST = fileURLToPath(new URL(".", import.meta.url));
export const VERSION = "0.2.0";

export interface RunOptions {
  cwd: string;
  outDir: string;
  /** Extra arguments for `playwright test` (config, project, files...). */
  playwrightArgs: string[];
  operators?: Operator[];
  maxMutants?: number;
  only?: string[];
  zeroTouch: boolean;
  /** One Playwright run per mutant instead of one batch run (for serial suites or shared state). */
  isolated?: boolean;
  /** Kill a single Playwright run after this long. */
  runTimeoutMs: number;
  log: (line: string) => void;
}

export interface PwRun {
  results: TestResult[];
  exitCode: number | null;
  output: string;
  durationMs: number;
}

function playwrightCli(cwd: string): string {
  try {
    return createRequire(join(cwd, "package.json")).resolve("@playwright/test/cli");
  } catch {
    throw new Error(`@playwright/test is not installed in ${cwd}`);
  }
}

export function runPlaywright(
  o: Pick<RunOptions, "cwd" | "outDir" | "playwrightArgs" | "zeroTouch" | "runTimeoutMs">,
  args: string[],
  env: Record<string, string>,
  resultsFile: string,
): Promise<PwRun> {
  const started = Date.now();
  const nodeOptions = [process.env.NODE_OPTIONS ?? "", o.zeroTouch ? `--import=${pathToFileURL(join(DIST, "register.js")).href}` : ""]
    .join(" ")
    .trim();
  rmSync(resultsFile, { force: true });
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [playwrightCli(o.cwd), "test", ...o.playwrightArgs, ...args, `--reporter=${join(DIST, "reporter.js")}`, "--retries=0"],
      {
        cwd: o.cwd,
        env: { ...process.env, ...env, NODE_OPTIONS: nodeOptions, PYRITE_RESULTS: resultsFile, PYRITE_DIR: o.outDir, FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-20_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    const timer = setTimeout(() => child.kill(), o.runTimeoutMs);
    child.on("close", (exitCode) => {
      clearTimeout(timer);
      const results = existsSync(resultsFile) ? (JSON.parse(readFileSync(resultsFile, "utf8")) as TestResult[]) : [];
      done({ results, exitCode, output, durationMs: Date.now() - started });
    });
  });
}

export function mergeRecordings(dir: string): Recording {
  const rec: Recording = { version: RECORDING_VERSION, tests: [], exchanges: [], texts: [], clicks: [], forms: [] };
  if (!existsSync(dir)) return rec;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const t = JSON.parse(readFileSync(join(dir, f), "utf8")) as TestRecording;
    rec.tests.push(t.test);
    rec.exchanges.push(...t.exchanges);
    rec.texts.push(...t.texts);
    rec.clicks.push(...t.clicks);
    rec.forms.push(...t.forms);
  }
  return rec;
}

function appliedCount(dir: string, mutantId: string): { applied: number; visible: number; seenAt?: number } {
  const total: { applied: number; visible: number; seenAt?: number } = { applied: 0, visible: 0 };
  if (!existsSync(dir)) return total;
  for (const f of readdirSync(dir).filter((f) => f.startsWith(`${mutantId}-`))) {
    const c = JSON.parse(readFileSync(join(dir, f), "utf8")) as { applied: number; visible?: number; seenAt?: number };
    total.applied += c.applied;
    total.visible += c.visible ?? 0;
    total.seenAt ??= c.seenAt;
  }
  return total;
}

const failed = (r: TestResult) => r.status !== "skipped" && r.status !== r.expectedStatus;

/**
 * `visible` is only defined for probed (data) mutants. A data mutant that fired but never reached
 * the screen, while every test stayed green, is `no-effect`: no UI test could have caught it, so
 * counting it as "survived" would blame the suite for a limitation of the mutant.
 */
export function verdictOf(selected: TestResult[], applied: number, visible?: number): { verdict: Verdict; detail?: string } {
  const ran = selected.filter((r) => r.status !== "skipped");
  if (ran.length === 0) return { verdict: "error", detail: "none of the selected tests ran" };
  const red = ran.filter(failed);
  if (applied === 0) {
    return { verdict: "not-applied", detail: red.length ? "tests failed but the mutant never fired: probably flaky" : "the mutated target was not reached" };
  }
  if (red.length === 0 && visible === 0) return { verdict: "no-effect", detail: "the wrong value never reached the screen, so no UI assertion could catch it" };
  if (red.length === 0) return { verdict: "survived" };
  if (red.every((r) => r.status === "timedOut")) return { verdict: "timeout" };
  return { verdict: "killed" };
}

export function scoreOf(results: MutantResult[]): number | null {
  const k = results.filter((r) => r.verdict === "killed" || r.verdict === "timeout").length;
  const s = results.filter((r) => r.verdict === "survived").length;
  return k + s === 0 ? null : Math.round((1000 * k) / (k + s)) / 10;
}

export async function run(o: RunOptions): Promise<Report> {
  const started = Date.now();
  const out = resolve(o.cwd, o.outDir);
  o = { ...o, outDir: out };
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "results"), { recursive: true });

  o.log("Recording a baseline run...");
  const base = await runPlaywright(o, [], { PYRITE_MODE: "record" }, join(out, "results", "baseline.json"));
  if (base.results.length === 0) {
    throw new Error(`The baseline run produced no results (exit ${base.exitCode}).\n${base.output.slice(-3000)}`);
  }
  const green = base.results.filter((r) => r.status === "passed" && r.expectedStatus === "passed");
  const excluded = base.results.filter((r) => failed(r)).map((r) => r.title);
  o.log(`Baseline: ${green.length} passed, ${excluded.length} failing (excluded), ${(base.durationMs / 1000).toFixed(1)}s`);
  if (green.length === 0) throw new Error("No test passed the baseline, so there is nothing to measure.");

  const recording = mergeRecordings(join(out, "recordings"));
  writeFileSync(join(out, "recording.json"), JSON.stringify(recording, null, 2));
  const byId = new Map(base.results.map((r) => [r.id, r]));

  let mutants = generate(recording, { operators: o.operators, eligibleTests: new Set(green.map((r) => r.id)) });
  if (o.only?.length) mutants = mutants.filter((m) => o.only!.includes(m.id));
  if (o.maxMutants && mutants.length > o.maxMutants) mutants = mutants.slice(0, o.maxMutants);
  writeFileSync(join(out, "mutants.json"), JSON.stringify(mutants, null, 2));
  writeFileSync(join(out, "budgets.json"), JSON.stringify(Object.fromEntries(green.map((r) => [r.key, r.durationMs]))));
  o.log(`Generated ${mutants.length} mutants from ${recording.exchanges.length} API responses, ${recording.texts.length} text observations, ${recording.clicks.length} clicks.`);

  const evaluate = (m: Mutant, selected: TestResult[], durationMs: number): MutantResult => {
    const { applied, visible, seenAt } = appliedCount(join(out, "applied"), m.id);
    const { verdict, detail } = verdictOf(selected, applied, m.probe ? visible : undefined);
    // The element that actually showed the wrong value is the evidence, confirmed by experiment.
    const seen = seenAt !== undefined ? m.probe?.candidates[seenAt] : undefined;
    const mutant: Mutant = seen && m.evidence ? { ...m, evidence: { ...m.evidence, element: seen.element, text: seen.text } } : m;
    return {
      mutant,
      verdict,
      detail,
      killers: selected.filter(failed).map((x) => ({ title: x.title, file: x.file, line: x.errorLine ?? x.line, error: x.error?.split("\n")[0] })),
      ran: selected.filter((x) => x.status !== "skipped").length,
      applied,
      visible: m.probe ? visible : undefined,
      seenAt,
      durationMs,
    };
  };
  const logResult = (i: number, r: MutantResult) =>
    o.log(`[${String(i + 1).padStart(String(mutants.length).length)}/${mutants.length}] ${r.verdict.padEnd(11)} ${r.mutant.operator.padEnd(16)} ${r.mutant.title}`);

  const results: MutantResult[] = [];
  if (o.isolated) {
    // One Playwright run per mutant: slow, but safe for serial suites and shared global state.
    for (const [i, m] of mutants.entries()) {
      const lines = m.tests.map((id) => byId.get(id)?.listLine).filter((l): l is string => !!l);
      const listFile = join(out, "results", `${m.id}.list.txt`);
      writeFileSync(listFile, `${[...new Set(lines)].join("\n")}\n`);
      const r = await runPlaywright(o, [`--test-list=${listFile}`], { PYRITE_MODE: "mutate", PYRITE_MUTANT_ID: m.id }, join(out, "results", `${m.id}.json`));
      const result = evaluate(m, r.results.filter((x) => m.tests.includes(x.id)), r.durationMs);
      results.push(result);
      logResult(i, result);
    }
  } else if (mutants.length) {
    // Batch: every mutant in one Playwright run. Test T is repeated N times and repetition i
    // carries schedule[T][i]; each mutant lives in its own browser context, so they run in parallel.
    const schedule: Record<string, string[]> = {};
    const lines = new Set<string>();
    for (const m of mutants) {
      for (const id of m.tests) {
        const t = byId.get(id);
        if (!t) continue;
        (schedule[t.key] ??= []).push(m.id);
        lines.add(t.listLine);
      }
    }
    const repeat = Math.max(...Object.values(schedule).map((l) => l.length));
    writeFileSync(join(out, "schedule.json"), JSON.stringify(schedule, null, 2));
    const listFile = join(out, "results", "batch.list.txt");
    writeFileSync(listFile, `${[...lines].join("\n")}\n`);
    o.log(`Running ${mutants.length} mutants in one Playwright run (${lines.size} tests x up to ${repeat} repetitions)...`);
    const r = await runPlaywright(o, [`--test-list=${listFile}`, `--repeat-each=${repeat}`], { PYRITE_MODE: "mutate" }, join(out, "results", "batch.json"));
    for (const [i, m] of mutants.entries()) {
      const selected = r.results.filter((x) => schedule[x.key]?.[x.repeatEachIndex] === m.id);
      const result = evaluate(m, selected, selected.reduce((sum, x) => sum + x.durationMs, 0));
      results.push(result);
      logResult(i, result);
    }
  }

  const counts = { killed: 0, survived: 0, timeout: 0, "no-effect": 0, "not-applied": 0, error: 0 } as Record<Verdict, number>;
  for (const r of results) counts[r.verdict] += 1;
  const report: Report = {
    tool: "pyrite",
    version: VERSION,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    baseline: { passed: green.length, failed: excluded.length, excluded },
    results,
    score: scoreOf(results),
    counts,
  };
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2));
  return report;
}
