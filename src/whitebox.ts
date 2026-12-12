/**
 * `pyrite coverage`: run the suite once with coverage on, and say which application code no test
 * ever executed. Browser coverage always (Chromium); server coverage when pyrite starts the
 * backend itself (`--server "<command>"`) and knows where its source lives (`--src`).
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { coverageMarkdown, type CoverageSummary, startServer, summarizeBrowser, summarizeServer, totals } from "./coverage.js";
import { runPlaywright } from "./runner.js";

export interface CoverageOptions {
  cwd: string;
  outDir: string;
  playwrightArgs: string[];
  zeroTouch: boolean;
  runTimeoutMs: number;
  /** Only count browser scripts from this origin, e.g. http://localhost:3000 */
  origin?: string;
  /** Start the backend under coverage with this shell command, then stop it after the run. */
  server?: string;
  /** URL that answers once the server is ready. */
  serverReadyUrl?: string;
  /** Root of the application's source, for server files (default: cwd). */
  src?: string;
  log: (line: string) => void;
}

export async function runCoverage(o: CoverageOptions): Promise<CoverageSummary & { passed: number; failed: number }> {
  const out = resolve(o.cwd, o.outDir);
  rmSync(join(out, "coverage"), { recursive: true, force: true });
  mkdirSync(join(out, "results"), { recursive: true });

  const server = o.server
    ? await startServer({ command: o.server, cwd: o.cwd, workDir: out, readyUrl: o.serverReadyUrl, log: o.log })
    : undefined;
  let run;
  try {
    o.log("Running the suite with coverage...");
    run = await runPlaywright({ ...o, outDir: out }, [], { PYRITE_MODE: "coverage" }, join(out, "results", "coverage.json"));
  } finally {
    await server?.stop();
  }
  if (run.results.length === 0) throw new Error(`The coverage run produced no results (exit ${run.exitCode}).\n${run.output.slice(-3000)}`);
  const passed = run.results.filter((r) => r.status === "passed").length;
  const failed = run.results.filter((r) => r.status === "failed" || r.status === "timedOut").length;

  const files = [
    ...summarizeBrowser(join(out, "coverage", "browser"), o.origin),
    ...(server ? summarizeServer(server.covDir, o.src ?? o.cwd, [out]) : []),
  ];
  const summary = totals(files);
  writeFileSync(join(out, "coverage.json"), JSON.stringify(summary, null, 2));
  writeFileSync(join(out, "coverage.md"), coverageMarkdown(summary));
  o.log(`Coverage: lines ${summary.lines.pct ?? "n/a"}%, functions ${summary.functions.pct ?? "n/a"}% over ${files.length} files (${passed} passed, ${failed} failed)`);
  return { ...summary, passed, failed };
}
