/**
 * App map: a reverse-engineered model of the application under test, built only from what the
 * recorded suite exercised. It answers "what does this app do, and what does our suite touch?":
 * the API surface with response shapes, which fields reach the screen and where, the pages,
 * the controls the tests click, the forms and their constraints, and the coverage gaps.
 */
import { relative } from "node:path";
import type { MutantResult, Recording, Report } from "./model.js";
import { link, patternKey } from "./provenance.js";

export function shapeOf(v: unknown, depth = 0): string {
  if (v === null || v === undefined) return "null";
  if (Array.isArray(v)) return v.length ? `${shapeOf(v[0], depth)}[${v.length}]` : "[]";
  if (v && typeof v === "object") {
    const keys = Object.keys(v);
    if (depth >= 2) return `{${keys.length} keys}`;
    return `{${keys.map((k) => {
      const child = (v as Record<string, unknown>)[k];
      return child && typeof child === "object" ? `${k}: ${shapeOf(child, depth + 1)}` : k;
    }).join(", ")}}`;
  }
  return typeof v;
}

const cell = (s: string) => s.replace(/\|/g, "\\|");

/**
 * With a report, data rows use the element the mutation run actually changed (confirmed by
 * experiment) and flag matches that turned out to be coincidental (no visible effect).
 */
export function toAppMap(rec: Recording, cwd: string, report?: Report): string {
  const byTarget = new Map<string, MutantResult>();
  for (const r of report?.results ?? []) if (r.mutant.target) byTarget.set(r.mutant.target, r);
  const title = new Map(rec.tests.map((t) => [t.id, `${relative(cwd, t.file).split("\\").join("/")}:${t.line}`]));
  const links = link(rec.exchanges, rec.texts);
  const lines: string[] = [
    "# App map",
    "",
    `Reverse-engineered by pyrite from ${rec.tests.length} recorded tests: ${rec.exchanges.length} JSON responses, ` +
      `${rec.texts.length} text observations, ${rec.clicks.length} clicks, ${rec.forms.length} form observations. ` +
      "Everything below was observed in the running app; nothing is inferred from source code.",
    "",
    "## API surface",
    "",
    "| Endpoint | Statuses | Response shape | Fields shown on screen | Tests |",
    "|---|---|---|---|---:|",
  ];

  const endpoints = new Map<string, { statuses: Set<number>; sample: unknown; tests: Set<string> }>();
  for (const e of rec.exchanges) {
    const k = `${e.method} ${e.route}`;
    const entry = endpoints.get(k) ?? { statuses: new Set(), sample: e.body, tests: new Set() };
    entry.statuses.add(e.status);
    entry.tests.add(e.testId);
    endpoints.set(k, entry);
  }
  const shown = new Map<string, Set<string>>();
  for (const l of links) {
    const k = `${l.exchange.method} ${l.exchange.route}`;
    shown.set(k, (shown.get(k) ?? new Set()).add(patternKey(l.leaf.pattern)));
  }
  for (const [k, e] of [...endpoints].sort()) {
    const fields = [...(shown.get(k) ?? [])].join(", ");
    const shape = e.sample === null ? "(body not captured: the page navigated away)" : `\`${cell(shapeOf(e.sample))}\``;
    lines.push(`| \`${k}\` | ${[...e.statuses].sort().join(", ")} | ${shape} | ${fields ? `\`${cell(fields)}\`` : "none"} | ${e.tests.size} |`);
  }

  lines.push(
    "",
    "## Data on screen",
    "",
    "Where each API field is rendered. *Confirmed* means a mutation run changed the value and saw it change in that element.",
    "",
    "| Field | Example | Page | Element | Evidence |",
    "|---|---|---|---|---|",
  );
  const seen = new Set<string>();
  for (const l of links) {
    const k = `${l.exchange.method} ${l.exchange.route} ${patternKey(l.leaf.pattern)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const r = byTarget.get(k);
    const element = r?.seenAt !== undefined ? r.mutant.evidence?.element.selector ?? l.text.element.selector : l.text.element.selector;
    const evidence = !r
      ? l.candidates.length > 1
        ? `matched by value; ${l.candidates.length} elements show it`
        : "matched by value"
      : r.verdict === "no-effect"
        ? "coincidental: changing it changed nothing on screen"
        : r.seenAt !== undefined
          ? "confirmed"
          : "matched by value";
    lines.push(`| \`${cell(k)}\` | ${cell(String(l.shown))} | \`${l.text.page}\` | \`${cell(element)}\` | ${evidence} |`);
  }

  const pages = new Map<string, { tests: Set<string>; clicks: Map<string, string>; forms: Set<string> }>();
  const pageEntry = (p: string) => {
    const e = pages.get(p) ?? { tests: new Set(), clicks: new Map(), forms: new Set() };
    pages.set(p, e);
    return e;
  };
  for (const t of rec.texts) pageEntry(t.page).tests.add(t.testId);
  for (const c of rec.clicks) pageEntry(c.page).clicks.set(c.element.selector, c.element.label ?? c.element.tag);
  for (const f of rec.forms) pageEntry(f.page).forms.add(`${f.form.selector} (${f.constraints.join(", ")})`);
  lines.push("", "## Pages", "", "| Page | Tests | Controls the tests click | Forms and constraints |", "|---|---:|---|---|");
  for (const [p, e] of [...pages].sort()) {
    const clicks = [...e.clicks].map(([sel, label]) => `"${cell(label)}" \`${cell(sel)}\``).join("<br>") || "none";
    lines.push(`| \`${p}\` | ${e.tests.size} | ${clicks} | ${[...e.forms].map(cell).join("<br>") || "none"} |`);
  }

  const gaps: string[] = [];
  for (const [k, e] of endpoints) {
    if (!shown.has(k)) gaps.push(`\`${k}\` is called by ${e.tests.size} test(s) but none of its response is visible on screen: only its side effects can be asserted.`);
  }
  const neverFailing = [...endpoints].filter(([, e]) => [...e.statuses].every((s) => s < 400)).map(([k]) => `\`${k}\``);
  if (neverFailing.length) gaps.push(`Error responses are never exercised for: ${neverFailing.join(", ")}.`);
  for (const [p, e] of pages) if (e.forms.size) gaps.push(`\`${p}\` has a form with constraints: make sure a test submits invalid input there.`);
  lines.push("", "## Gaps worth a test", "", ...(gaps.length ? gaps.map((g) => `- ${g}`) : ["- none found"]), "");
  lines.push("## Tests recorded", "", ...rec.tests.map((t) => `- \`${title.get(t.id)}\` ${t.title}`), "");
  return lines.join("\n");
}
