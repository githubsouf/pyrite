#!/usr/bin/env node
/**
 * pyrite run     record the suite, inject realistic bugs, report which ones the suite misses
 * pyrite map     print the reverse-engineered app map from the last recording
 * pyrite report  print the last report
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { toAppMap } from "./appmap.js";
import type { Operator, Recording, Report } from "./model.js";
import { ALL_OPERATORS } from "./operators.js";
import { toMarkdown, toText } from "./report.js";
import { run, VERSION } from "./runner.js";

const HELP = `pyrite ${VERSION}: mutation testing for Playwright suites, without touching your app's source.

Usage
  pyrite run [options] [-- <playwright test args>]
  pyrite map [--out <dir>]
  pyrite report [--out <dir>] [--format text|md|json]

Run options
  --min-score <n>       exit 1 when the mutation score is below n (0-100)
  --operators <list>    comma-separated subset of: ${ALL_OPERATORS.join(", ")}
  --max-mutants <n>     run at most n mutants
  --mutant <id>         run only this mutant (repeatable)
  --out <dir>           working directory for recordings and reports (default .pyrite)
  --no-zero-touch       do not redirect @playwright/test imports (use when tests import pyrite-e2e/test)
  --isolated            one Playwright run per mutant (slower; for serial suites or shared global state)
  --run-timeout <s>     kill a single Playwright run after s seconds (default 600)

Everything after "--" goes to "playwright test", e.g. -- --config e2e/playwright.config.ts --project chromium
`;

function fail(message: string): never {
  console.error(`pyrite: ${message}`);
  process.exit(2);
}

async function main(argv: string[]): Promise<number> {
  const dash = argv.indexOf("--");
  const own = dash >= 0 ? argv.slice(0, dash) : argv;
  const playwrightArgs = dash >= 0 ? argv.slice(dash + 1) : [];
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      "min-score": { type: "string" },
      operators: { type: "string" },
      "max-mutants": { type: "string" },
      mutant: { type: "string", multiple: true },
      out: { type: "string", default: ".pyrite" },
      "no-zero-touch": { type: "boolean", default: false },
      isolated: { type: "boolean", default: false },
      "run-timeout": { type: "string", default: "600" },
      format: { type: "string", default: "text" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  const command = positionals[0];
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 2;
  }
  const cwd = process.cwd();
  const out = resolve(cwd, values.out!);

  if (command === "run") {
    const operators = values.operators?.split(",").map((s) => s.trim()) as Operator[] | undefined;
    for (const op of operators ?? []) if (!ALL_OPERATORS.includes(op)) fail(`unknown operator "${op}"`);
    const minScore = values["min-score"] === undefined ? undefined : Number(values["min-score"]);
    if (minScore !== undefined && !(minScore >= 0 && minScore <= 100)) fail("--min-score must be between 0 and 100");
    const report = await run({
      cwd,
      outDir: out,
      playwrightArgs,
      operators,
      maxMutants: values["max-mutants"] ? Number(values["max-mutants"]) : undefined,
      only: values.mutant,
      zeroTouch: !values["no-zero-touch"],
      isolated: values.isolated,
      runTimeoutMs: Number(values["run-timeout"]) * 1000,
      log: (line) => console.log(line),
    });
    const recording = JSON.parse(readFileSync(join(out, "recording.json"), "utf8")) as Recording;
    writeFileSync(join(out, "report.md"), toMarkdown(report, cwd, recording.tests));
    writeFileSync(join(out, "app-map.md"), toAppMap(recording, cwd, report));
    console.log(toText(report, cwd, join(out, "report.md")));
    console.log(`App map:     ${join(values.out!, "app-map.md")}`);
    if (minScore !== undefined && (report.score ?? 0) < minScore) {
      console.log(`\nFAILED: mutation score ${report.score ?? "n/a"}% is below --min-score ${minScore}%`);
      return 1;
    }
    return 0;
  }

  if (command === "map") {
    const file = join(out, "recording.json");
    if (!existsSync(file)) fail(`no recording in ${out}; run "pyrite run" first`);
    const reportFile = join(out, "report.json");
    const report = existsSync(reportFile) ? (JSON.parse(readFileSync(reportFile, "utf8")) as Report) : undefined;
    console.log(toAppMap(JSON.parse(readFileSync(file, "utf8")) as Recording, cwd, report));
    return 0;
  }

  if (command === "report") {
    const file = join(out, "report.json");
    if (!existsSync(file)) fail(`no report in ${out}; run "pyrite run" first`);
    const report = JSON.parse(readFileSync(file, "utf8")) as Report;
    if (values.format === "json") console.log(JSON.stringify(report, null, 2));
    else if (values.format === "md") {
      const recording = JSON.parse(readFileSync(join(out, "recording.json"), "utf8")) as Recording;
      console.log(toMarkdown(report, cwd, recording.tests));
    } else console.log(toText(report, cwd, join(out, "report.md")));
    return 0;
  }

  fail(`unknown command "${command}"\n\n${HELP}`);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(`pyrite: ${err.message}`);
    process.exit(2);
  },
);
