/**
 * The explorer's hands and eyes: a real Chromium on the app under test, with pyrite's recorder
 * attached. Every journey the explorer walks becomes a recording in the same format as a test run,
 * so the app map, the provenance links and the mutants all work on explored behaviour too.
 *
 * Safety: the browser never leaves the app's origin, and controls that look destructive (delete,
 * sign out, pay...) are refused unless the run allows them. Explore a test environment anyway.
 */
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { startRecording } from "../fixture.js";
import type { TestRecording } from "../model.js";

export interface ElementInfo {
  ref: string;
  role: string;
  name: string;
  /** A Playwright locator a generated test can use as is, e.g. page.getByRole('button', { name: 'Add' }). */
  locator: string;
  type?: string;
  href?: string;
  required?: boolean;
  value?: string;
}

export interface Snapshot {
  url: string;
  title: string;
  headings: string[];
  text: string;
  elements: ElementInfo[];
}

export interface JourneyStep {
  action: string;
  locator?: string;
  value?: string;
  /** Path and headline right after the step: what a test can assert. */
  after: { url: string; headings: string[] };
}

export interface Journey {
  name: string;
  goal: string;
  steps: JourneyStep[];
  /** What the app did wrong while walking it: server errors, uncaught page errors. */
  problems: string[];
  recording?: TestRecording;
}

export const DESTRUCTIVE = /\b(delete|remove account|deactivate|log ?out|sign ?out|unsubscribe|pay now|purchase|transfer|wipe|reset all)\b/i;

/** Runs inside the page: tag visible interactive elements with refs and describe them. */
function snapshotScript(): Snapshot {
  const visible = (el: Element) => {
    const r = (el as HTMLElement).getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  };
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  const q = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  const labelOf = (el: Element) => {
    const id = el.getAttribute("id");
    const byFor = id ? document.querySelector(`label[for="${CSS.escape(id)}"]`) : null;
    const wrap = el.closest("label");
    return clean(el.getAttribute("aria-label") || byFor?.textContent || wrap?.textContent || "");
  };
  const roleOf = (el: Element) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || (tag === "input" && ["submit", "button", "reset"].includes(type))) return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") return type === "checkbox" ? "checkbox" : type === "radio" ? "radio" : "textbox";
    return tag;
  };
  // refs are per snapshot: drop the old ones so a hidden element cannot keep a reused ref
  for (const old of Array.from(document.querySelectorAll("[data-pyrite-ref]"))) old.removeAttribute("data-pyrite-ref");
  const els = Array.from(document.querySelectorAll("a[href], button, input, select, textarea, [role=button], [role=link], [role=tab], [role=menuitem], [onclick]"))
    .filter((el) => visible(el) && !(el as HTMLInputElement).disabled && (el as HTMLInputElement).type !== "hidden")
    .slice(0, 80);
  const elements = els.map((el, i) => {
    const ref = `e${i + 1}`;
    el.setAttribute("data-pyrite-ref", ref);
    const role = roleOf(el);
    const label = labelOf(el);
    const name = clean(label || (el as HTMLElement).innerText || el.getAttribute("placeholder") || el.getAttribute("name") || el.getAttribute("title") || "");
    const testId = el.getAttribute("data-testid");
    const nameOf = (o: Element) => clean(labelOf(o) || (o as HTMLElement).innerText || o.getAttribute("placeholder") || o.getAttribute("name") || "");
    const twins = name ? els.filter((o) => roleOf(o) === role && nameOf(o) === name) : [];
    const byRole = name && ["button", "link", "checkbox", "radio", "combobox", "tab", "menuitem"].includes(role) ? `getByRole(${q(role)}, { name: ${q(name)} })` : undefined;
    // Several controls with the same name (an "Add to cart" per product): scope to the nearest
    // container with a test id or id that holds only this one, like a human-written test would.
    let scoped: string | undefined;
    if (byRole && twins.length > 1) {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const tid = p.getAttribute("data-testid");
        const pid = p.id && !/\d{3,}/.test(p.id) ? p.id : "";
        if (!tid && !pid) continue;
        if (twins.filter((t) => p!.contains(t)).length !== 1) break;
        scoped = `${tid ? `page.getByTestId(${q(tid)})` : `page.locator(${q(`#${pid}`)})`}.${byRole}`;
        break;
      }
    }
    const locator = testId
      ? `page.getByTestId(${q(testId)})`
      : byRole && twins.length === 1
        ? `page.${byRole}`
        : scoped
          ? scoped
          : label && twins.length === 1
            ? `page.getByLabel(${q(label)})`
            : el.getAttribute("name")
              ? `page.locator(${q(`${el.tagName.toLowerCase()}[name="${el.getAttribute("name")}"]`)})`
              : byRole
                ? `page.${byRole}.nth(${twins.indexOf(el)})`
                : `page.locator(${q(`[data-pyrite-ref="${ref}"]`)}) /* no stable locator: add a data-testid */`;
    const input = el as HTMLInputElement;
    return {
      ref,
      role,
      name,
      locator,
      type: input.type || undefined,
      href: el.getAttribute("href") ?? undefined,
      required: input.required || undefined,
      value: ["input", "select", "textarea"].includes(el.tagName.toLowerCase()) ? clean(input.value) || undefined : undefined,
    };
  });
  return {
    url: location.pathname + location.search,
    title: document.title,
    headings: Array.from(document.querySelectorAll("h1, h2, h3")).filter(visible).map((h) => clean(h.textContent)).slice(0, 10),
    text: (document.body?.innerText ?? "").replace(/\n{3,}/g, "\n\n").slice(0, 3000),
    elements,
  };
}

export class ExploreBrowser {
  private browser?: Browser;
  private context?: BrowserContext;
  private page?: Page;
  private finish?: () => Promise<TestRecording>;
  private current?: Journey;
  private counter = 0;
  readonly journeys: Journey[] = [];
  readonly origin: string;

  constructor(
    readonly baseUrl: string,
    private readonly o: { headless?: boolean; allowDestructive?: boolean; storageState?: string } = {},
  ) {
    this.origin = new URL(baseUrl).origin;
  }

  async open(): Promise<void> {
    const { chromium } = await import("@playwright/test");
    this.browser = await chromium.launch({ headless: this.o.headless ?? true });
  }

  /** A journey is one fresh browser context: one recording, one candidate test. */
  async startJourney(name: string, goal: string, path = "/"): Promise<Snapshot> {
    await this.endJourney();
    if (!this.browser) await this.open();
    this.counter += 1;
    this.context = await this.browser!.newContext({ baseURL: this.baseUrl, storageState: this.o.storageState });
    this.finish = await startRecording(this.context, { id: `explore-${this.counter}`, file: "explored", line: this.counter, title: name, project: "explore" });
    this.page = await this.context.newPage();
    const journey: Journey = { name, goal, steps: [], problems: [] };
    this.current = journey;
    this.page.on("pageerror", (e) => journey.problems.push(`uncaught page error on ${this.path()}: ${e.message.split("\n")[0]}`));
    this.page.on("response", (r) => {
      if (r.status() >= 500 && r.url().startsWith(this.origin)) journey.problems.push(`${r.request().method()} ${new URL(r.url()).pathname} answered ${r.status()}`);
    });
    return this.act({ action: `goto ${path}` }, () => this.page!.goto(this.resolve(path)));
  }

  async endJourney(): Promise<Journey | undefined> {
    const j = this.current;
    if (!j || !this.context) return undefined;
    j.recording = await this.finish!();
    await this.context.close().catch(() => undefined);
    this.journeys.push(j);
    this.current = undefined;
    this.context = undefined;
    return j;
  }

  async close(): Promise<void> {
    await this.endJourney();
    await this.browser?.close().catch(() => undefined);
  }

  private path(): string {
    try {
      const u = new URL(this.page!.url());
      return u.pathname + u.search;
    } catch {
      return "?";
    }
  }

  private resolve(path: string): string {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.origin) throw new Error(`refused: ${url.origin} is outside the app under test (${this.origin})`);
    return url.href;
  }

  private need(): Page {
    if (!this.page || !this.current) throw new Error("no journey in progress: call start_journey first");
    return this.page;
  }

  async snapshot(): Promise<Snapshot> {
    return this.need().evaluate(snapshotScript);
  }

  private async element(ref: string) {
    const page = this.need();
    const loc = page.locator(`[data-pyrite-ref="${ref.replace(/"/g, "")}"]`);
    if ((await loc.count()) === 0) throw new Error(`no element ${ref} on the page any more: call observe again`);
    const info = await loc.first().evaluate((el) => ({
      text: ((el as HTMLElement).innerText || el.getAttribute("aria-label") || el.getAttribute("value") || "").trim(),
      href: el.getAttribute("href"),
    }));
    if (!this.o.allowDestructive && DESTRUCTIVE.test(info.text)) throw new Error(`refused: "${info.text}" looks destructive (run with --allow-destructive on a disposable environment)`);
    if (info.href && /^https?:/.test(info.href) && new URL(info.href).origin !== this.origin) throw new Error(`refused: link leaves the app (${info.href})`);
    return loc.first();
  }

  private async locatorOf(ref: string): Promise<string | undefined> {
    const snap = await this.snapshot().catch(() => undefined);
    return snap?.elements.find((e) => e.ref === ref)?.locator;
  }

  /** Run one action, let the app settle, stay on origin, log the step, return what the page shows now. */
  private async act(step: Omit<JourneyStep, "after">, fn: () => Promise<unknown>): Promise<Snapshot> {
    const page = this.need();
    await fn();
    await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => undefined);
    if (new URL(page.url()).origin !== this.origin) {
      await page.goBack().catch(() => undefined);
      throw new Error("refused: the action navigated outside the app, went back");
    }
    const snap = await this.snapshot();
    this.current!.steps.push({ ...step, after: { url: snap.url, headings: snap.headings } });
    return snap;
  }

  async goto(path: string): Promise<Snapshot> {
    const page = this.need();
    return this.act({ action: `goto ${path}` }, () => page.goto(this.resolve(path)));
  }

  async click(ref: string): Promise<Snapshot> {
    const locator = await this.locatorOf(ref);
    const el = await this.element(ref);
    return this.act({ action: "click", locator }, () => el.click({ timeout: 5000 }));
  }

  async fill(ref: string, value: string): Promise<Snapshot> {
    const locator = await this.locatorOf(ref);
    const el = await this.element(ref);
    return this.act({ action: "fill", locator, value }, () => el.fill(value, { timeout: 5000 }));
  }

  async select(ref: string, value: string): Promise<Snapshot> {
    const locator = await this.locatorOf(ref);
    const el = await this.element(ref);
    return this.act({ action: "select", locator, value }, () => el.selectOption(value, { timeout: 5000 }));
  }

  async press(key: string): Promise<Snapshot> {
    const page = this.need();
    return this.act({ action: `press ${key}` }, () => page.keyboard.press(key));
  }

  async back(): Promise<Snapshot> {
    const page = this.need();
    return this.act({ action: "back" }, () => page.goBack());
  }
}

/** Compact text form of a snapshot for the model: what is on screen and what it can act on. */
export function describeSnapshot(s: Snapshot): string {
  const els = s.elements
    .map((e) => `${e.ref} ${e.role} "${e.name}"${e.type && !["submit", "button"].includes(e.type) ? ` type=${e.type}` : ""}${e.required ? " required" : ""}${e.href ? ` href=${e.href}` : ""}${e.value ? ` value="${e.value}"` : ""}`)
    .join("\n");
  return [`URL: ${s.url}`, `Title: ${s.title}`, `Headings: ${s.headings.join(" | ") || "(none)"}`, "", "Visible text:", s.text, "", "Interactive elements:", els || "(none)"].join("\n");
}
