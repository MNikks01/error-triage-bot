import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { extractEvent, verifySentrySignature } from "../../src/modules/ingest/sentry.js";
import { sentryPayload } from "../helpers.js";

const secret = "test-secret-0123456789";
const sign = (body: string, s = secret) => createHmac("sha256", s).update(body).digest("hex");

describe("verifySentrySignature", () => {
  const body = JSON.stringify(sentryPayload());
  it("accepts a valid signature", () => expect(verifySentrySignature(body, sign(body), secret)).toBe(true));
  it.each([
    ["missing", undefined],
    ["malformed", "nothex"],
    ["wrong secret", sign(body, "other-secret-0123456")],
    ["tampered body", sign(`${body} `)],
  ])("rejects %s", (_name, sig) => expect(verifySentrySignature(body, sig, secret)).toBe(false));
});

describe("extractEvent", () => {
  it("reads both error and event_alert payload shapes", () => {
    const e = sentryPayload().data.error;
    expect(extractEvent({ action: "created", data: { error: e } })?.event_id).toBe(e.event_id);
    expect(extractEvent({ action: "triggered", data: { event: e } })?.event_id).toBe(e.event_id);
  });
  it("returns null for payloads without a valid event", () => {
    expect(extractEvent({ action: "created", data: {} })).toBeNull();
    expect(extractEvent({ action: "created", data: { error: { event_id: "not-an-id" } } })).toBeNull();
    expect(extractEvent("junk")).toBeNull();
  });
});
