/** Renders a run as terminal text and as Markdown, with a concrete assertion for every survivor. */
import { relative } from "node:path";
import type { ElementRef, Mutant, Report, Verdict } from "./model.js";

const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export function locatorOf(el: ElementRef): string {
  if (el.testId) return `page.getByTestId(${q(el.testId)})`;
  const anchored = el.selector.match(/^\[data-testid="((?:[^"\\]|\\.)*)"\] > (.+)$/);
  if (anchored) return `page.getByTestId(${q(anchored[1].replace(/\\(.)/g, "$1"))}).locator(${q(anchored[2])})`;
  return `page.locator(${q(el.selector)})`;
}

/** The assertion that would have killed the mutant, or guidance when no exact assertion exists. */
export function suggestion(m: Mutant): string {
  const e = m.evidence;
  const exact = e ? `await expect(${locatorOf(e.element)}).${e.text.length <= 60 ? "toHaveText" : "toContainText"}(${q(e.text.length <= 60 ? e.text : e.shown)});` : undefined;
  switch (m.operator) {
    case "data.value":
    case "data.text":
    case "data.swap":
    case "api.empty":
      return exact ?? "// assert the exact rendered value, not only that the element is visible";
    case "api.error":
      return exact
        ? `// nothing noticed the failure; asserting the data it renders would:\n${exact}`
        : `// add a test that fails ${m.network?.method} ${m.network?.route} with page.route() and asserts the error state`;
    case "ui.dead-click":
      return `// after the click, assert what it changes (URL, a visible result, a request):\n// await expect(page).toHaveURL(...)   or   await expect(<result>).toHaveText(...)`;
    case "ui.no-validation":
      return `// add a negative test: submit invalid input in ${m.dom?.selector} on ${m.dom?.page} and assert it is rejected`;
  }
}

const rel = (cwd: string, file: string) => relative(cwd, file).split("\\").join("/");

const pct = (s: number | null) => (s === null ? "n/a" : `${s}%`);

export function summaryLine(r: Report): string {
  const c = r.counts;
  const caught = c.killed + c.timeout;
  return `Mutation score ${pct(r.score)}: ${caught} of ${caught + c.survived} injected bugs caught` +
    (c["no-effect"] || c["not-applied"] || c.error ? `; ${c["no-effect"] + c["not-applied"] + c.error} inconclusive excluded` : "");
}

export function toText(r: Report, cwd: string, reportPath: string): string {
  const out: string[] = ["", summaryLine(r), ""];
  const survivors = r.results.filter((x) => x.verdict === "survived");
  if (survivors.length) {
    out.push(`Survivors: bugs this suite would let through (${survivors.length})`, "");
    for (const s of survivors) {
      out.push(`  ${s.mutant.operator}  ${s.mutant.title}`);
      if (s.mutant.evidence) out.push(`    shown at ${s.mutant.evidence.page}  ${locatorOf(s.mutant.evidence.element)}  "${s.mutant.evidence.text.slice(0, 60)}"`);
      out.push(`    add: ${suggestion(s.mutant).split("\n").pop()}`, "");
    }
  }
  out.push(`Full report: ${rel(cwd, reportPath)}`);
  return out.join("\n");
}

const VERDICT_TEXT: Record<Verdict, string> = {
  killed: "caught",
  timeout: "caught by timeout",
  survived: "missed",
  "no-effect": "no visible effect",
  "not-applied": "not applied",
  error: "error",
};

function testsLine(m: Mutant, byId: Map<string, { title: string; file: string; line: number }>, cwd: string): string {
  return m.tests
    .map((id) => byId.get(id))
    .filter((t): t is { title: string; file: string; line: number } => !!t)
    .map((t) => `\`${rel(cwd, t.file)}:${t.line}\` ${t.title}`)
    .join("<br>");
}

export function toMarkdown(r: Report, cwd: string, tests: { id: string; title: string; file: string; line: number }[]): string {
  const byId = new Map(tests.map((t) => [t.id, t]));
  const c = r.counts;
  const lines: string[] = [
    "# pyrite report",
    "",
    `**${summaryLine(r)}**`,
    "",
    `Baseline: ${r.baseline.passed} passing tests${r.baseline.failed ? `, ${r.baseline.failed} failing tests excluded` : ""}. ` +
      `Run took ${(r.durationMs / 1000).toFixed(0)}s. Mutants are realistic bugs injected into the running app ` +
      "(network responses and DOM), never into its source.",
    "",
    "| Verdict | Mutants |",
    "|---|---:|",
    ...(["killed", "timeout", "survived", "no-effect", "not-applied", "error"] as Verdict[]).filter((v) => c[v]).map((v) => `| ${VERDICT_TEXT[v]} | ${c[v]} |`),
    "",
  ];

  const survivors = r.results.filter((x) => x.verdict === "survived");
  if (survivors.length) {
    lines.push("## Missed: bugs this suite would let through", "");
    survivors.forEach((s, i) => {
      const m = s.mutant;
      lines.push(`### ${i + 1}. \`${m.operator}\` ${m.title}`, "", `- **Bug simulated:** ${m.bug}`);
      if (m.evidence) lines.push(`- **Visible at:** \`${m.evidence.page}\` in \`${m.evidence.element.selector}\`, showing "${m.evidence.text.slice(0, 80)}"`);
      lines.push(`- **Tests that saw it and stayed green:** ${testsLine(m, byId, cwd) || "-"}`, "", "```ts", suggestion(m), "```", "");
    });
  }

  const killed = r.results.filter((x) => x.verdict === "killed" || x.verdict === "timeout");
  if (killed.length) {
    lines.push("## Caught", "", "| Mutant | Caught by | First error |", "|---|---|---|");
    for (const k of killed) {
      const t = k.killers[0];
      const err = (t?.error ?? "").replace(/\|/g, "\\|").slice(0, 100);
      lines.push(`| \`${k.mutant.operator}\` ${k.mutant.title.replace(/\|/g, "\\|")} | ${t ? `\`${rel(cwd, t.file)}:${t.line}\` ${t.title}` : "-"} | ${err} |`);
    }
    lines.push("");
  }

  const other = r.results.filter((x) => x.verdict === "no-effect" || x.verdict === "not-applied" || x.verdict === "error");
  if (other.length) {
    lines.push("## Inconclusive (excluded from the score)", "", "| Mutant | Verdict | Why |", "|---|---|---|");
    for (const o of other) lines.push(`| \`${o.mutant.operator}\` ${o.mutant.title.replace(/\|/g, "\\|")} | ${o.verdict} | ${o.detail ?? ""} |`);
    lines.push("");
  }
  if (r.baseline.excluded.length) {
    lines.push("## Excluded tests (red in the baseline)", "", ...r.baseline.excluded.map((t) => `- ${t}`), "");
  }
  return lines.join("\n");
}
