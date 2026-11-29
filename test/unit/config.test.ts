import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = { DATABASE_URL: "postgres://u:p@localhost:5432/db", SENTRY_CLIENT_SECRET: "s".repeat(16), USER_HASH_SALT: "x".repeat(16) };

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const c = loadConfig({ ...base });
    expect(c).toMatchObject({
      PORT: 3000,
      CLUSTER_DISTANCE: 0.2,
      DIGEST_INTERVAL_HOURS: 24,
      HINT_MODEL: "claude-opus-5-5",
      TRUST_PROXY: false,
    });
  });
  it("treats empty optional values as unset", () => {
    const c = loadConfig({ ...base, SLACK_WEBHOOK_URL: "", ANTHROPIC_API_KEY: "" });
    expect(c.SLACK_WEBHOOK_URL).toBeUndefined();
    expect(c.ANTHROPIC_API_KEY).toBeUndefined();
  });
  it("fails fast on bad values", () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...base, SENTRY_CLIENT_SECRET: "short" })).toThrow(/SENTRY_CLIENT_SECRET/);
    expect(() => loadConfig({ ...base, SLACK_WEBHOOK_URL: "https://evil.example/hook" })).toThrow(/hooks.slack.com/);
  });
});
