/**
 * Provenance: which JSON value ends up in which element on screen.
 *
 * This is the reverse-engineering core. A value is linked to an element when one of its usual
 * renderings (49.5 -> "49.50", "$49.50", "49,50 €", "1,234.50") appears as a whole token in the
 * element's own visible text. Ambiguous values (shown by many elements, or too short to be
 * meaningful) are dropped instead of guessed: a wrong link would produce a misleading report.
 */
import type { ElementRef, Exchange, JsonPath, TextObservation } from "./model.js";

/** Numeric, UUID and long hex path segments are identifiers. Mirrored in inpage.ts. */
export const isIdSegment = (seg: string) =>
  /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg);

/** `/api/orders/1042?x=1` -> `/api/orders/:id`. */
export function routeOf(url: string): string {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    path = url.split("?")[0];
  }
  return path
    .split("/")
    .map((seg) => (isIdSegment(seg) ? ":id" : seg))
    .join("/");
}

export interface Leaf {
  /** Concrete path, e.g. `["lines", 0, "price"]`. */
  path: JsonPath;
  /** Path with array indices replaced by `"*"`, e.g. `["lines", "*", "price"]`. */
  pattern: JsonPath;
  key: string;
  value: string | number;
}

export function leaves(body: unknown, path: JsonPath = [], out: Leaf[] = []): Leaf[] {
  if (Array.isArray(body)) {
    body.forEach((item, i) => leaves(item, [...path, i], out));
  } else if (body && typeof body === "object") {
    for (const [k, v] of Object.entries(body)) leaves(v, [...path, k], out);
  } else if (typeof body === "number" || typeof body === "string") {
    const key = String([...path].reverse().find((p) => typeof p === "string") ?? "");
    out.push({ path, pattern: path.map((p) => (typeof p === "number" ? "*" : p)), key, value: body });
  }
  return out;
}

export const patternKey = (p: JsonPath) => p.map((s) => (s === "*" ? "[*]" : `.${s}`)).join("") || "(root)";

/** Identifiers are data the user cannot meaningfully assert on; mutating them only produces noise. */
export const isIdentifierKey = (key: string) => /(^|_)id$|Id$|^uuid$|^slug$|^href$|^url$/i.test(key);

/** Ways a number is commonly rendered. Longest first so "49.50" wins over "49.5". */
export function numberRenderings(n: number): string[] {
  const out = new Set<string>([String(n)]);
  if (!Number.isInteger(n)) out.add(n.toFixed(2));
  for (const locale of ["en-US", "fr-FR", "de-DE"]) {
    out.add(n.toLocaleString(locale));
    out.add(n.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

const normalizeSpaces = (s: string) => s.replace(/[   ]/g, " ");
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Finds the first rendering of `value` that appears as a whole token in `text`. */
export function findRendering(value: string | number, text: string): string | null {
  const hay = normalizeSpaces(text);
  if (typeof value === "number") {
    for (const r of numberRenderings(value)) {
      const re = new RegExp(`(?<![\\d.,])${escapeRe(normalizeSpaces(r))}(?![\\d]|[.,]\\d)`);
      if (re.test(hay)) return r;
    }
    return null;
  }
  const needle = normalizeSpaces(value.trim());
  if (needle.length < 3) return null;
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(needle)}(?![\\p{L}\\p{N}])`, "u");
  return re.test(hay) ? value.trim() : null;
}

/** Numbers below 10 and short strings match too much UI chrome (quantities, page numbers) to be trusted. */
export function isMeaningful(value: string | number): boolean {
  if (typeof value === "number") return Math.abs(value) >= 10 || !Number.isInteger(value);
  const v = value.trim();
  return v.length >= 3 && !/^(true|false|null|ok|yes|no)$/i.test(v) && !/^https?:\/\//.test(v);
}

export interface Link {
  exchange: Exchange;
  leaf: Leaf;
  text: TextObservation;
  shown: string;
  /** All elements that showed the value (the chosen one first). Values can collide across fields. */
  candidates: TextObservation[];
}

/**
 * Links JSON leaves to the element that renders them. The link must be causal: the text has to be
 * seen in the same test, on the page that made the request, after the response arrived. Without
 * that rule, a price shown on the product list "explains" the same price in a later cart response,
 * and the resulting mutant can never be caught (an equivalent mutant).
 * Among matching elements the one with the shortest text wins (the most specific node);
 * a value matched by more than `maxElements` distinct elements is considered ambiguous.
 */
export function link(exchanges: Exchange[], texts: TextObservation[], maxElements = 3, slackMs = 20): Link[] {
  const byTest = new Map<string, TextObservation[]>();
  for (const t of texts) {
    const list = byTest.get(t.testId) ?? [];
    list.push(t);
    byTest.set(t.testId, list);
  }
  const links: Link[] = [];
  for (const ex of exchanges) {
    const seen = (byTest.get(ex.testId) ?? []).filter((t) => t.page === ex.page && t.at >= ex.at - slackMs);
    for (const leaf of leaves(ex.body)) {
      if (!isMeaningful(leaf.value) || isIdentifierKey(leaf.key)) continue;
      const hits: { text: TextObservation; shown: string }[] = [];
      for (const t of seen) {
        const shown = findRendering(leaf.value, t.text);
        if (shown) hits.push({ text: t, shown });
      }
      const distinct = new Set(hits.map((h) => `${h.text.page} ${h.text.element.selector}`));
      if (hits.length === 0 || distinct.size > maxElements) continue;
      hits.sort((a, b) => a.text.text.length - b.text.text.length);
      const candidates: TextObservation[] = [];
      for (const h of hits) if (!candidates.some((c) => c.element.selector === h.text.element.selector)) candidates.push(h.text);
      links.push({ exchange: ex, leaf, ...hits[0], candidates });
    }
  }
  return links;
}

export function describeElement(el: ElementRef): string {
  return el.testId ? `[data-testid="${el.testId}"]` : el.selector;
}
