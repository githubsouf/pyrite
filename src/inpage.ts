/**
 * Scripts injected into every page with `context.addInitScript`. Playwright serializes these
 * functions, so each one must be self-contained: no imports, no references to outer scope.
 * The page-path rule (numeric, UUID and long hex segments become `:id`) mirrors `isIdSegment`
 * in provenance.ts; keep them in sync.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Record mode: reports visible text, clicks and form constraints through the `__pyrite` binding. */
export function recorderScript(): void {
  const w = window as any;
  if (w.__pyriteRecorder) return;
  w.__pyriteRecorder = true;

  const send = (kind: string, payload: unknown) => {
    try {
      w.__pyrite?.(kind, payload);
    } catch {
      /* page is going away */
    }
  };
  const isId = (seg: string) =>
    /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg);
  const pagePath = () =>
    location.pathname
      .split("/")
      .map((seg) => (isId(seg) ? ":id" : seg))
      .join("/");
  const ident = (s: string) => (w.CSS?.escape ? w.CSS.escape(s) : s.replace(/[^a-zA-Z0-9_-]/g, "\\$&"));
  const quoted = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;

  /** Short, stable, human-readable: test id, then a unique attribute, then a path anchored on the nearest test id or id. */
  const selectorFor = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    const tid = el.getAttribute("data-testid");
    if (tid) return `[data-testid=${quoted(tid)}]`;
    if (el.id && !/\d{3,}/.test(el.id)) return `#${ident(el.id)}`;
    for (const attr of ["data-id", "name", "aria-label", "href", "type"]) {
      const v = el.getAttribute(attr);
      if (!v) continue;
      const s = `${tag}[${attr}=${quoted(v)}]`;
      if (document.querySelectorAll(s).length === 1) return s;
    }
    const parts: string[] = [];
    let cur: Element | null = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const t = cur.getAttribute("data-testid");
      if (cur !== el && t) {
        parts.unshift(`[data-testid=${quoted(t)}]`);
        break;
      }
      if (cur !== el && cur.id && !/\d{3,}/.test(cur.id)) {
        parts.unshift(`#${ident(cur.id)}`);
        break;
      }
      const name = cur.tagName.toLowerCase();
      const parent: Element | null = cur.parentElement;
      const siblings = parent ? Array.from(parent.children) : [];
      const unique = Array.from(cur.classList).find((c) => siblings.filter((s) => s.classList.contains(c)).length === 1);
      if (unique) parts.unshift(`${name}.${ident(unique)}`);
      else {
        const same = siblings.filter((c) => c.tagName === cur!.tagName);
        parts.unshift(same.length > 1 ? `${name}:nth-of-type(${same.indexOf(cur) + 1})` : name);
      }
      cur = parent;
    }
    return parts.join(" > ");
  };

  const labelFor = (el: Element) =>
    (el.getAttribute("aria-label") || (el as HTMLElement).innerText || (el as HTMLInputElement).value || el.getAttribute("title") || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 60);

  const describe = (el: Element) => ({
    selector: selectorFor(el),
    tag: el.tagName.toLowerCase(),
    testId: el.getAttribute("data-testid") ?? undefined,
    label: labelFor(el) || undefined,
  });

  const lastSeen = new Map<string, number>();
  const seenForms = new Set<string>();
  let queue: unknown[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let budget = 5000;

  const scanForms = () => {
    const found: unknown[] = [];
    for (const form of Array.from(document.forms)) {
      const constraints: string[] = [];
      for (const c of Array.from(form.elements) as HTMLInputElement[]) {
        const name = c.name || c.id || c.type;
        if (c.required) constraints.push(`${name}:required`);
        if (c.pattern) constraints.push(`${name}:pattern`);
        if (["email", "url", "number", "tel", "date"].includes(c.type)) constraints.push(`${name}:type=${c.type}`);
        for (const a of ["min", "max", "minlength", "maxlength"]) if (c.hasAttribute(a)) constraints.push(`${name}:${a}`);
      }
      const key = `${pagePath()} ${selectorFor(form)} ${constraints.join(",")}`;
      if (constraints.length && !seenForms.has(key)) {
        seenForms.add(key);
        found.push({ page: pagePath(), form: describe(form), constraints });
      }
    }
    return found;
  };

  const flush = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    for (const f of scanForms()) send("form", f);
    if (queue.length) {
      send("texts", queue);
      queue = [];
    }
  };

  // Called by the fixture at the end of a test: returns what is still queued, synchronously.
  w.__pyriteDrain = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const out = { texts: queue, forms: scanForms() };
    queue = [];
    return out;
  };

  const capture = (root: Node | null) => {
    if (!root || budget <= 0) return;
    const start = root.nodeType === Node.TEXT_NODE ? root.parentNode : root;
    if (!start) return;
    const owners = new Set<Element>();
    if (root.nodeType === Node.TEXT_NODE && root.nodeValue?.trim() && root.parentElement) owners.add(root.parentElement);
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeValue && n.nodeValue.trim() && n.parentElement) owners.add(n.parentElement);
    }
    const now = Date.now();
    for (const el of owners) {
      if (el.closest("script,style,noscript,template,head")) continue;
      if ((el as any).checkVisibility && !(el as any).checkVisibility()) continue;
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      if (!text) continue;
      const element = describe(el);
      const key = `${pagePath()}|${element.selector}|${text}`;
      // Re-record a text rendered again later (e.g. after a refetch), so links stay causal.
      if (now - (lastSeen.get(key) ?? -Infinity) < 500) continue;
      lastSeen.set(key, now);
      budget -= 1;
      queue.push({ page: pagePath(), element, text, at: now });
    }
    if (!timer) timer = setTimeout(flush, 120);
  };

  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "characterData") capture(r.target);
      else r.addedNodes.forEach((n) => capture(n));
    }
  }).observe(document, { subtree: true, childList: true, characterData: true });

  document.addEventListener("DOMContentLoaded", () => capture(document.body));
  addEventListener("pagehide", flush);

  document.addEventListener(
    "click",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const el = target?.closest(
        'button, a[href], [role="button"], [role="link"], [role="tab"], [role="menuitem"], input[type="submit"], input[type="button"], input[type="checkbox"], input[type="radio"], summary',
      );
      if (el) send("click", { page: pagePath(), element: describe(el) });
    },
    true,
  );
}

/** Mutate mode: breaks one control or one form, and reports through `__pyriteApplied` when it did. */
export function saboteurScript(cfg: { kind: "dead-click" | "no-validation"; page: string; selector: string }): void {
  const w = window as any;
  const isId = (seg: string) =>
    /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg);
  const pagePath = () =>
    location.pathname
      .split("/")
      .map((seg) => (isId(seg) ? ":id" : seg))
      .join("/");
  let reported = false;
  const applied = () => {
    if (reported) return;
    reported = true;
    try {
      w.__pyriteApplied?.();
    } catch {
      /* ignore */
    }
  };

  if (cfg.kind === "dead-click") {
    const swallow = (event: Event) => {
      if (pagePath() !== cfg.page || !(event.target instanceof Node)) return;
      for (const el of Array.from(document.querySelectorAll(cfg.selector))) {
        if (el.contains(event.target)) {
          event.stopImmediatePropagation();
          event.preventDefault();
          if (event.type === "click") applied();
          return;
        }
      }
    };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "touchstart", "touchend"]) {
      addEventListener(type, swallow, true);
    }
    return;
  }

  const strip = () => {
    if (pagePath() !== cfg.page) return;
    for (const form of Array.from(document.querySelectorAll(cfg.selector)) as HTMLFormElement[]) {
      if (form.dataset.pyriteStripped) continue;
      form.dataset.pyriteStripped = "1";
      form.noValidate = true;
      for (const c of Array.from(form.elements) as HTMLInputElement[]) {
        for (const a of ["required", "pattern", "min", "max", "minlength", "maxlength"]) c.removeAttribute(a);
        if (["email", "url", "number", "tel", "date"].includes(c.type)) c.type = "text";
      }
      applied();
    }
  };
  new MutationObserver(strip).observe(document, { subtree: true, childList: true });
  document.addEventListener("DOMContentLoaded", strip);
}

/** Mutate mode, data mutants: reports through `__pyriteVisible` once the mutated value is on screen. */
export function probeScript(cfg: { page: string; candidates: { element: { selector: string } }[]; needles: string[] }): void {
  const w = window as any;
  const isId = (seg: string) =>
    /^\d+$/.test(seg) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg) || /^[0-9a-f]{16,}$/i.test(seg);
  const pagePath = () =>
    location.pathname
      .split("/")
      .map((seg) => (isId(seg) ? ":id" : seg))
      .join("/");
  const norm = (s: string) => s.replace(/[\u00a0\u202f\u2009]/g, " ").replace(/\s+/g, " ");
  const needles = cfg.needles.map(norm);
  let done = false;
  const check = () => {
    if (done || pagePath() !== cfg.page) return;
    for (const [i, c] of cfg.candidates.entries()) {
      for (const el of Array.from(document.querySelectorAll(c.element.selector))) {
        const text = norm(el.textContent ?? "");
        if (needles.some((n) => text.includes(n))) {
          done = true;
          try {
            w.__pyriteVisible?.(i);
          } catch {
            /* ignore */
          }
          return;
        }
      }
    }
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, characterData: true });
  document.addEventListener("DOMContentLoaded", check);
}
