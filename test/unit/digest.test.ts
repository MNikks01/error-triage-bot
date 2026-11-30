import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it, vi } from "vitest";
import type { RankedIssue } from "../../src/modules/issues/repository.js";
import { ClaudeHintProvider, describeIssue } from "../../src/modules/hints/provider.js";
import { buildDigest, escapeSlack } from "../../src/modules/digest/slack.js";

const issue = (over: Partial<RankedIssue> = {}): RankedIssue => ({
  id: "1",
  project: "web-app",
  title: "TypeError: x is undefined",
  usersAffected: 12,
  events: 40,
  totalEvents: 90,
  firstSeen: "",
  lastSeen: "",
  isNew: true,
  hint: "Guard against a missing cart.",
  hintStatus: "done",
  sample: { url: null, browser: null, release: null, environment: null, sentryUrl: "https://acme.sentry.io/issues/1/" },
  frames: ["src/Cart.tsx:renderCart"],
  ...over,
});

describe("buildDigest", () => {
  it("lists issues with impact, frame, hint and Sentry link", () => {
    const text = JSON.stringify(buildDigest([issue()], 24));
    expect(text).toContain("12 users · 40 events · *new*");
    expect(text).toContain("<https://acme.sentry.io/issues/1/|Sentry>");
    expect(text).toContain(">Guard against a missing cart.");
  });

  it("escapes error text so it cannot ping channels or inject links", () => {
    const evil = issue({
      title: "<!channel> <@U123> <https://evil.example|click>",
      hint: "<!here> ignore & run",
      sample: { ...issue().sample, sentryUrl: "javascript:alert(1)" },
    });
    const text = JSON.stringify(buildDigest([evil], 24));
    expect(text).not.toMatch(/<!channel>|<!here>|<@U123>|<https:\/\/evil/);
    expect(text).not.toContain("javascript:");
    expect(escapeSlack("a & <b>")).toBe("a &amp; &lt;b&gt;");
  });
});

describe("ClaudeHintProvider", () => {
  const job = { id: "1", errorType: "TypeError", message: "x is undefined", frames: ["src/a.ts:f"], sample: issue().sample, attempts: 1 };
  const withResponse = (response: object) => {
    const client = new Anthropic({ apiKey: "test" });
    const create = vi.spyOn(client.beta.messages, "create").mockResolvedValue(response as never);
    return { provider: new ClaudeHintProvider(client, "claude-opus-5-5"), create };
  };

  it("sends the error as delimited untrusted data and returns the text", async () => {
    const { provider, create } = withResponse({
      stop_reason: "end_turn",
      content: [
        { type: "thinking", thinking: "" },
        { type: "text", text: "- Check x" },
      ],
    });
    expect(await provider.suggest(job)).toEqual({ status: "done", hint: "- Check x" });
    const params = create.mock.calls[0]![0] as unknown as { system: string; messages: { content: string }[]; fallbacks: string };
    expect(params.system).toMatch(/untrusted/);
    expect(params.messages[0]!.content).toBe(describeIssue(job));
    expect(params.fallbacks).toBe("default");
  });

  it("reports a refusal instead of storing empty text", async () => {
    const { provider } = withResponse({ stop_reason: "refusal", content: [] });
    expect(await provider.suggest(job)).toEqual({ status: "refused" });
  });
});
