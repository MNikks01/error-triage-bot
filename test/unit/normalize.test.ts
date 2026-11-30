import { describe, expect, it } from "vitest";
import { maskMessage, normalizeEvent, normalizeFilename } from "../../src/modules/ingest/normalize.js";
import { extractEvent } from "../../src/modules/ingest/sentry.js";
import { sentryPayload } from "../helpers.js";

const salt = "0123456789abcdef";
const norm = (o: Parameters<typeof sentryPayload>[0] = {}) => normalizeEvent(extractEvent(sentryPayload(o))!, salt);

describe("maskMessage", () => {
  it.each([
    ["Failed for jane@x.io", "Failed for <email>"],
    ["GET https://api.x.com/v1/users/42?x=1 failed", "GET <url> failed"],
    ["id 550e8400-e29b-41d4-a716-446655440000", "id <uuid>"],
    ["from 10.0.0.12", "from <ip>"],
    ["chunk 3f2a91bc8e1f failed", "chunk <hex> failed"],
    ["order 98213 total 12", "order <n> total <n>"],
    ["token eyJhbGciOi.eyJzdWIi.c2lnbmF0", "token <jwt>"],
  ])("%s", (raw, masked) => expect(maskMessage(raw)).toBe(masked));
});

describe("normalizeFilename", () => {
  it("drops origin, query and content hashes", () => {
    expect(normalizeFilename("https://cdn.acme.com/static/js/main.3f2a91bc.chunk.js?v=2")).toBe("static/js/main.chunk.js");
    expect(normalizeFilename("app:///src/Cart.tsx")).toBe("src/Cart.tsx");
  });
});

describe("normalizeEvent", () => {
  it("keeps only what triage needs and removes PII", () => {
    const e = norm();
    expect(e.errorType).toBe("TypeError");
    expect(e.message).toBe("Cannot read properties of undefined (reading 'id') for user <email> at order <n>");
    expect(e.frames).toEqual(["static/js/main.chunk.js:renderCart", "static/js/main.chunk.js:CheckoutPage"]);
    expect(e.sample).toEqual({
      url: "https://shop.acme.com/checkout",
      browser: "Chrome 131.0",
      release: "web@2.14.0",
      environment: "production",
      sentryUrl: expect.stringMatching(/^https:\/\/acme\.sentry\.io/),
    });
    const stored = JSON.stringify(e);
    for (const secret of ["jane.doe", "203.0.113.7", "user-1", "secret123", "session=abc", "clicked pay"])
      expect(stored).not.toContain(secret);
    expect(e.userHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gives the same fingerprint across releases and different volatile values", () => {
    expect(norm({ value: "Cannot read properties of undefined (reading 'id') for user a@b.co at order 1234" }).fingerprint).toBe(
      norm().fingerprint,
    );
  });

  it("gives a different fingerprint for a different error or code path", () => {
    expect(norm({ value: "Network request failed" }).fingerprint).not.toBe(norm().fingerprint);
    expect(norm({ fn: "applyCoupon" }).fingerprint).not.toBe(norm().fingerprint);
  });

  it("hashes users consistently and tolerates events without a user or stack", () => {
    expect(norm({ userId: "u9" }).userHash).toBe(norm({ userId: "u9" }).userHash);
    expect(norm({ userId: null }).userHash).toBeNull();
    const bare = normalizeEvent(extractEvent({ action: "created", data: { error: { event_id: "f".repeat(32), message: "boom" } } })!, salt);
    expect(bare).toMatchObject({ errorType: "Error", message: "boom", frames: [], project: "default" });
  });
});
