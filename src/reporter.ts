/**
 * Minimal Playwright reporter: writes one row per test result to $PYRITE_RESULTS, including the
 * exact `--test-list` line for the test, so mutant runs select tests the way Playwright itself does.
 */
import { writeFileSync } from "node:fs";
import { relative, sep } from "node:path";
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult as PwTestResult } from "@playwright/test/reporter";
import { testKey, type TestResult } from "./model.js";

const ANSI = /\u001b\[[0-9;]*m/g;

function titles(test: TestCase): string[] {
  const out = [test.title];
  for (let s: Suite | undefined = test.parent; s && s.type === "describe"; s = s.parent) out.unshift(s.title);
  return out;
}

export default class PyriteReporter implements Reporter {
  private rows: TestResult[] = [];
  private rootDir = process.cwd();

  printsToStdio(): boolean {
    return false;
  }

  onBegin(config: FullConfig, _suite: Suite): void {
    this.rootDir = config.rootDir;
  }

  onTestEnd(test: TestCase, result: PwTestResult): void {
    const message = result.error?.message?.replace(ANSI, "").trim();
    const project = test.parent.project()?.name ?? "";
    const file = relative(this.rootDir, test.location.file).split(sep).join("/");
    this.rows.push({
      id: test.id,
      file: test.location.file,
      line: test.location.line,
      title: titles(test).join(" > "),
      project,
      listLine: [`[${project}]`, file, ...titles(test)].join(" › "),
      key: testKey(project, test.location.file, titles(test)),
      repeatEachIndex: test.repeatEachIndex,
      status: result.status,
      expectedStatus: test.expectedStatus,
      retry: result.retry,
      durationMs: result.duration,
      error: message ? message.split("\n").slice(0, 6).join("\n") : undefined,
      errorLine: result.error?.location?.line,
    });
  }

  onEnd(_result: FullResult): void {
    const out = process.env.PYRITE_RESULTS;
    if (out) writeFileSync(out, JSON.stringify(this.rows, null, 2));
  }
}
