import { Router, type Request, type RequestHandler } from "express";
import { extractEvent, INGESTED_RESOURCES, verifySentrySignature } from "./sentry.js";
import type { IngestService } from "./service.js";

type RawRequest = Request & { rawBody?: string };

/** Signed Sentry webhook. Redeliveries are idempotent: the event id is the primary key of issue_events. */
export function ingestRoutes(deps: { service: IngestService; secret: string; limit: RequestHandler }): Router {
  return Router().post("/webhooks/sentry", deps.limit, async (req: RawRequest, res) => {
    const signature = req.headers["sentry-hook-signature"];
    if (!verifySentrySignature(req.rawBody ?? "", typeof signature === "string" ? signature : undefined, deps.secret)) {
      return void res.status(401).json({ error: "Invalid signature" });
    }
    const resource = req.headers["sentry-hook-resource"];
    if (typeof resource !== "string" || !INGESTED_RESOURCES.has(resource)) return void res.status(202).json({ status: "ignored" });

    const event = extractEvent(req.body);
    if (!event) return void res.status(400).json({ error: "Payload has no usable error event" });
    res.status(202).json(await deps.service.ingest(event));
  });
}
