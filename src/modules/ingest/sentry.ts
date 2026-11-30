import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

/** Verifies Sentry's `sentry-hook-signature`: hex HMAC-SHA256 of the raw body with the integration's client secret. */
export function verifySentrySignature(rawBody: string, signature: string | undefined, secret: string): boolean {
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  return timingSafeEqual(expected, Buffer.from(signature, "hex"));
}

const Frame = z
  .object({
    filename: z.string().nullish(),
    abs_path: z.string().nullish(),
    function: z.string().nullish(),
    module: z.string().nullish(),
    in_app: z.boolean().nullish(),
  })
  .passthrough();

const ExceptionValue = z
  .object({
    type: z.string().nullish(),
    value: z.string().nullish(),
    stacktrace: z
      .object({ frames: z.array(Frame).nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

/** The subset of a Sentry event we use. Everything else (request bodies, cookies, breadcrumbs) is dropped. */
export const SentryEvent = z
  .object({
    event_id: z.string().regex(/^[0-9a-f-]{32,36}$/i),
    project: z.union([z.string(), z.number()]).nullish(),
    title: z.string().max(2000).nullish(),
    message: z.string().nullish(),
    culprit: z.string().nullish(),
    platform: z.string().nullish(),
    release: z.string().nullish(),
    environment: z.string().nullish(),
    datetime: z.string().nullish(),
    web_url: z.string().nullish(),
    exception: z
      .object({ values: z.array(ExceptionValue).nullish() })
      .passthrough()
      .nullish(),
    user: z
      .object({ id: z.union([z.string(), z.number()]).nullish(), ip_address: z.string().nullish() })
      .passthrough()
      .nullish(),
    request: z.object({ url: z.string().nullish(), headers: z.unknown() }).passthrough().nullish(),
    contexts: z
      .object({ browser: z.object({ name: z.string().nullish(), version: z.string().nullish() }).passthrough().nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export type SentryEvent = z.infer<typeof SentryEvent>;

const Envelope = z.object({
  action: z.string(),
  data: z.object({ error: SentryEvent.optional(), event: SentryEvent.optional() }).passthrough(),
});

/** Resources we ingest: `error` (Errors webhook) and `event_alert` (alert rule action). Others are acknowledged and ignored. */
export const INGESTED_RESOURCES = new Set(["error", "event_alert"]);

export function extractEvent(body: unknown): SentryEvent | null {
  const parsed = Envelope.safeParse(body);
  if (!parsed.success) return null;
  return parsed.data.data.error ?? parsed.data.data.event ?? null;
}
