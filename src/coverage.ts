/**
 * White-box view of an E2E run: which code the tests actually executed.
 *
 *   browser   V8 JS coverage of every page, collected per test through Playwright (Chromium only)
 *   server    V8 coverage of a local Node backend: pyrite starts it with NODE_V8_COVERAGE and a
 *             small preload that exits cleanly when asked, which is what makes V8 flush its data
 *
 * Both produce V8 ScriptCoverage, so one summarizer turns them into what an agent can act on:
 * per file, the functions no test ever entered and the line ranges that never ran.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrowserContext, Page } from "@playwright/test";

/** V8's format, as returned by Playwright's page.coverage and written by NODE_V8_COVERAGE. */
export interface V8Range {
  startOffset: number;
  endOffset: number;
  count: number;
}
export interface V8Function {
  functionName: string;
  ranges: V8Range[];
  isBlockCoverage?: boolean;
}
export interface ScriptCoverage {
  url: string;
  source?: string;
  functions: V8Function[];
}

export interface FileCoverage {
  /** URL for browser scripts, path relative to the source root for server files. */
  file: string;
  side: "browser" | "server";
  lines: { total: number; covered: number };
  functions: { total: number; covered: number };
  /** Functions no test ever entered: the strongest white-box signal. */
  uncoveredFunctions: { name: string; line: number }[];
  /** Line ranges (1-based, inclusive) that never ran, largest first. */
  uncoveredRanges: { from: number; to: number }[];
}

export interface CoverageSummary {
  files: FileCoverage[];
  lines: { total: number; covered: number; pct: number | null };
  functions: { total: number; covered: number; pct: number | null };
}

const safeName = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, "_");

/** Test-side collector: start JS coverage on every page of the context, write it when the test ends. */
export async function collectCoverage(context: BrowserContext, testId: string, dir: string): Promise<() => Promise<void>> {
  const started = new Map<Page, Promise<unknown>>();
  const start = (page: Page) => {
    // Chromium only. Other browsers have no page.coverage; the test still runs, just uncounted.
    started.set(page, page.coverage?.startJSCoverage({ resetOnNavigation: false }).catch(() => undefined) ?? Promise.resolve());
  };
  for (const page of context.pages()) start(page);
  context.on("page", start);
  return async () => {
    const entries: ScriptCoverage[] = [];
    for (const [page, ready] of started) {
      await ready;
      const got = await page.coverage?.stopJSCoverage().catch(() => []);
      for (const e of got ?? []) entries.push({ url: e.url, source: e.source, functions: e.functions });
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${safeName(testId)}.json`), JSON.stringify(entries));
  };
}

/**
 * Executed bytes of one script: V8 lists ranges outer-first (the script, then each function, then
 * its blocks), so painting them in order leaves every byte with its innermost count.
 */
export function executedBytes(length: number, functions: V8Function[]): Uint8Array {
  const out = new Uint8Array(length);
  for (const fn of functions) {
    for (const r of fn.ranges) {
      const end = Math.min(r.endOffset, length);
      out.fill(r.count > 0 ? 1 : 0, Math.max(0, r.startOffset), end);
    }
  }
  return out;
}

const lineOf = (source: string, offset: number) => {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) if (source.charCodeAt(i) === 10) line++;
  return line;
};

/** Merge several runs of the same script and turn them into lines, functions and gaps. */
export function summarizeScript(file: string, side: "browser" | "server", source: string, runs: V8Function[][]): FileCoverage {
  const ran = new Uint8Array(source.length);
  const fnCovered = new Map<string, { name: string; offset: number; covered: boolean }>();
  for (const functions of runs) {
    const bytes = executedBytes(source.length, functions);
    for (let i = 0; i < bytes.length; i++) if (bytes[i]) ran[i] = 1;
    for (const fn of functions) {
      const whole = fn.ranges[0];
      // The script's own top-level "function" (empty name at offset 0) is not something to test.
      if (!whole || (!fn.functionName && whole.startOffset === 0)) continue;
      const key = `${whole.startOffset}:${whole.endOffset}`;
      const prev = fnCovered.get(key);
      fnCovered.set(key, { name: fn.functionName || "(anonymous)", offset: whole.startOffset, covered: (prev?.covered ?? false) || whole.count > 0 });
    }
  }
  // A line counts when it has code on it; it is covered when any of that code ran.
  const lineState: ("code-ran" | "code-not-run" | "blank")[] = [];
  let line = 0;
  let hasCode = false;
  let anyRan = false;
  const flush = () => {
    lineState[line] = !hasCode ? "blank" : anyRan ? "code-ran" : "code-not-run";
    line++;
    hasCode = false;
    anyRan = false;
  };
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (c === "\n") {
      flush();
      continue;
    }
    if (c.trim() && !(c === "}" || c === ")" || c === ";" || c === "{")) {
      hasCode = true;
      if (ran[i]) anyRan = true;
    }
  }
  flush();
  const total = lineState.filter((s) => s !== "blank").length;
  const covered = lineState.filter((s) => s === "code-ran").length;
  const gaps: { from: number; to: number }[] = [];
  let open: number | undefined;
  for (let i = 0; i <= lineState.length; i++) {
    const s = lineState[i];
    if (s === "code-not-run") open ??= i + 1;
    else if (s === "code-ran" || i === lineState.length) {
      if (open !== undefined) gaps.push({ from: open, to: i });
      open = undefined;
    }
  }
  // trim trailing blank lines out of each gap
  const trimmed = gaps.map((g) => {
    let to = g.to;
    while (to > g.from && lineState[to - 1] === "blank") to--;
    return { from: g.from, to };
  });
  const fns = [...fnCovered.values()];
  return {
    file,
    side,
    lines: { total, covered },
    functions: { total: fns.length, covered: fns.filter((f) => f.covered).length },
    uncoveredFunctions: fns.filter((f) => !f.covered).map((f) => ({ name: f.name, line: lineOf(source, f.offset) })).sort((a, b) => a.line - b.line),
    uncoveredRanges: trimmed.sort((a, b) => b.to - b.from - (a.to - a.from)).slice(0, 25),
  };
}

const pct = (covered: number, total: number) => (total ? Math.round((covered / total) * 1000) / 10 : null);

export function totals(files: FileCoverage[]): CoverageSummary {
  const lt = files.reduce((s, f) => s + f.lines.total, 0);
  const lc = files.reduce((s, f) => s + f.lines.covered, 0);
  const ft = files.reduce((s, f) => s + f.functions.total, 0);
  const fc = files.reduce((s, f) => s + f.functions.covered, 0);
  return { files, lines: { total: lt, covered: lc, pct: pct(lc, lt) }, functions: { total: ft, covered: fc, pct: pct(fc, ft) } };
}

/** Browser scripts worth reporting: the app's own code, not extensions, vendors or data: URLs. */
export function isAppScript(url: string, origin?: string): boolean {
  if (!/^https?:\/\//.test(url)) return false;
  if (origin && !url.startsWith(origin)) return false;
  return !/\/node_modules\/|\/@vite\/|\/@react-refresh|\/vendor[s]?[.-]|\/chunk-vendor/i.test(url);
}

/** Read every per-test browser file in `dir` and summarize the app's scripts. */
export function summarizeBrowser(dir: string, origin?: string): FileCoverage[] {
  if (!existsSync(dir)) return [];
  const byUrl = new Map<string, { source: string; runs: V8Function[][] }>();
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    for (const e of JSON.parse(readFileSync(join(dir, name), "utf8")) as ScriptCoverage[]) {
      if (!isAppScript(e.url, origin) || e.source === undefined) continue;
      const entry = byUrl.get(e.url) ?? { source: e.source, runs: [] };
      entry.runs.push(e.functions);
      byUrl.set(e.url, entry);
    }
  }
  return [...byUrl].map(([url, e]) => summarizeScript(url, "browser", e.source, e.runs));
}

/** Read NODE_V8_COVERAGE output and summarize the server files under `srcRoot` (node_modules excluded). */
export function summarizeServer(dir: string, srcRoot: string, exclude: string[] = []): FileCoverage[] {
  if (!existsSync(dir)) return [];
  const root = resolve(srcRoot);
  const byFile = new Map<string, V8Function[][]>();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("coverage-") || !name.endsWith(".json")) continue;
    const { result } = JSON.parse(readFileSync(join(dir, name), "utf8")) as { result: ScriptCoverage[] };
    for (const e of result ?? []) {
      if (!e.url.startsWith("file:")) continue;
      const path = fileURLToPath(e.url);
      const rel = relative(root, path);
      if (rel.startsWith("..") || isAbsolute(rel) || /(^|[\\/])node_modules[\\/]/.test(rel)) continue;
      // pyrite's own files (the preload, generated tests) are not the application
      if (exclude.some((x) => !relative(resolve(x), path).startsWith(".."))) continue;
      byFile.set(path, [...(byFile.get(path) ?? []), e.functions]);
    }
  }
  const out: FileCoverage[] = [];
  for (const [path, runs] of byFile) {
    if (!existsSync(path)) continue;
    out.push(summarizeScript(relative(root, path).replace(/\\/g, "/"), "server", readFileSync(path, "utf8"), runs));
  }
  return out;
}

// ---------------------------------------------------------------- server under coverage

/**
 * Runs inside the server process (via NODE_OPTIONS=--require). V8 only writes NODE_V8_COVERAGE when
 * the process exits normally, and killing a process on Windows is never normal; so pyrite asks the
 * server to exit by creating a file, which works the same on every OS and through npm wrappers.
 */
const PRELOAD = `
const fs = require("node:fs");
const stop = process.env.PYRITE_STOP_FILE;
if (stop) setInterval(() => { if (fs.existsSync(stop)) process.exit(0); }, 150).unref();
`;

export interface ServerHandle {
  child: ChildProcess;
  covDir: string;
  stop(): Promise<void>;
}

export async function startServer(o: { command: string; cwd: string; workDir: string; readyUrl?: string; timeoutMs?: number; log?: (l: string) => void }): Promise<ServerHandle> {
  const covDir = join(o.workDir, "coverage", "server-raw");
  rmSync(covDir, { recursive: true, force: true });
  mkdirSync(covDir, { recursive: true });
  const preload = join(o.workDir, "coverage", "preload.cjs");
  writeFileSync(preload, PRELOAD);
  const stopFile = join(o.workDir, "coverage", "STOP");
  rmSync(stopFile, { force: true });
  // forward slashes and quotes: NODE_OPTIONS treats backslashes inside quotes as escapes
  const nodeOptions = `${process.env.NODE_OPTIONS ?? ""} --require "${preload.replace(/\\/g, "/")}"`.trim();
  const child = spawn(o.command, {
    cwd: o.cwd,
    shell: true,
    env: { ...process.env, NODE_V8_COVERAGE: covDir, NODE_OPTIONS: nodeOptions, PYRITE_STOP_FILE: stopFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (c: Buffer) => (output = (output + c).slice(-4000)));
  child.stderr?.on("data", (c: Buffer) => (output = (output + c).slice(-4000)));
  let exited = false;
  child.on("exit", () => (exited = true));

  if (o.readyUrl) {
    const deadline = Date.now() + (o.timeoutMs ?? 60_000);
    for (;;) {
      if (exited) throw new Error(`the server command exited before ${o.readyUrl} answered:\n${output}`);
      try {
        const r = await fetch(o.readyUrl);
        if (r.status < 500) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`${o.readyUrl} did not answer within ${(o.timeoutMs ?? 60_000) / 1000}s:\n${output}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  o.log?.(`Server started under coverage: ${o.command}`);

  return {
    child,
    covDir,
    async stop() {
      writeFileSync(stopFile, "stop");
      const deadline = Date.now() + 10_000;
      while (!exited && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      if (!exited && child.pid) {
        // Did not exit by itself: no coverage from it, but do not leave it running.
        if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"]);
        else child.kill("SIGKILL");
      }
      // A shell wrapper can exit before the node process it started has finished writing.
      await new Promise((r) => setTimeout(r, 300));
    },
  };
}

// ---------------------------------------------------------------- reporting

export function coverageMarkdown(s: CoverageSummary, title = "Coverage of the E2E suite"): string {
  const lines = [`# ${title}`, ""];
  lines.push(`Lines: **${s.lines.pct ?? "n/a"}%** (${s.lines.covered}/${s.lines.total}). Functions: **${s.functions.pct ?? "n/a"}%** (${s.functions.covered}/${s.functions.total}).`, "");
  if (!s.files.length) {
    lines.push("No application code was measured. Browser coverage needs Chromium; server coverage needs `--server` and `--src`.");
    return lines.join("\n");
  }
  lines.push("| Side | File | Lines | Functions | Never entered |", "|---|---|---:|---:|---|");
  for (const f of [...s.files].sort((a, b) => a.lines.covered / (a.lines.total || 1) - b.lines.covered / (b.lines.total || 1))) {
    const never = f.uncoveredFunctions.slice(0, 6).map((u) => `\`${u.name}\`:${u.line}`).join(", ") + (f.uncoveredFunctions.length > 6 ? ", ..." : "");
    lines.push(`| ${f.side} | \`${f.file}\` | ${pct(f.lines.covered, f.lines.total) ?? "n/a"}% | ${f.functions.covered}/${f.functions.total} | ${never || "-"} |`);
  }
  lines.push("", "Uncovered functions are the first thing to test: no E2E test ever reached them, so no E2E test can catch a bug in them.");
  return lines.join("\n");
}
