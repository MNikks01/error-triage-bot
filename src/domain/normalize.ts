import { createHash } from "node:crypto";
import type { SentryEvent } from "../sentry/webhook.js";

export interface NormalizedEvent {
  eventId: string;
  project: string;
  errorType: string;
  /** Message with PII-like and volatile tokens masked; safe to store and to send to the LLM. */
  message: string;
  /** Up to five most recent in-app frames, "file:function", minified hashes removed. */
  frames: string[];
  fingerprint: string;
  title: string;
  userHash: string | null;
  sample: { url: string | null; browser: string | null; release: string | null; environment: string | null; sentryUrl: string | null };
}

const MASKS: [RegExp, string][] = [
  [/\bhttps?:\/\/[^\s'"`)]+/gi, "<url>"],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, "<email>"],
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>"],
  [/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>"],
  [/\b\d{1,3}(\.\d{1,3}){3}\b/g, "<ip>"],
  [/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, "<hex>"],
  [/\b\d{2,}\b/g, "<n>"],
];

export function maskMessage(raw: string): string {
  let s = raw.slice(0, 1000);
  for (const [re, token] of MASKS) s = s.replace(re, token);
  return s.replace(/\s+/g, " ").trim();
}

/** "https://cdn.x.com/static/js/main.3f2a91bc.chunk.js?v=2" -> "static/js/main.chunk.js" */
export function normalizeFilename(raw: string): string {
  const path = raw.replace(/^[a-z]+:\/\/[^/]*\//i, "").replace(/[?#].*$/, "");
  return path.replace(/[.-][0-9a-f]{6,}(?=\.)/gi, "").replace(/^\/+/, "");
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export function normalizeEvent(e: SentryEvent, userHashSalt: string): NormalizedEvent {
  const exc = e.exception?.values?.at(-1);
  const errorType = (exc?.type ?? "Error").slice(0, 100);
  const message = maskMessage(exc?.value ?? e.message ?? e.title ?? "");
  const allFrames = exc?.stacktrace?.frames ?? [];
  const inApp = allFrames.filter((f) => f.in_app);
  const frames = (inApp.length ? inApp : allFrames)
    .slice(-5)
    .reverse()
    .map((f) => `${normalizeFilename(f.filename ?? f.abs_path ?? f.module ?? "?")}:${(f.function ?? "?").slice(0, 100)}`);
  const user = e.user?.id ?? e.user?.ip_address;
  const browser = e.contexts?.browser?.name ? `${e.contexts.browser.name} ${e.contexts.browser.version ?? ""}`.trim() : null;
  const url = e.request?.url ? e.request.url.replace(/[?#].*$/, "") : null;
  return {
    eventId: e.event_id.replace(/-/g, "").toLowerCase(),
    project: String(e.project ?? "default").slice(0, 100),
    errorType,
    message,
    frames,
    fingerprint: sha256([errorType, message, ...frames.slice(0, 3)].join("\n")),
    title: `${errorType}: ${message}`.slice(0, 300),
    userHash: user === undefined || user === null ? null : sha256(`${userHashSalt}:${user}`),
    sample: { url, browser, release: e.release ?? null, environment: e.environment ?? null, sentryUrl: e.web_url ?? null },
  };
}
