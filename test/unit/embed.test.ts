import { describe, expect, it } from "vitest";
import { cosineDistance, EMBEDDING_DIMS, embeddingText, HashingEmbedder } from "../../src/modules/ingest/embed.js";

const embedder = new HashingEmbedder();
const text = (message: string, fn = "renderCart") =>
  embeddingText({ errorType: "TypeError", message, frames: [`static/js/main.chunk.js:${fn}`, "static/js/main.chunk.js:CheckoutPage"] });
const dist = async (a: string, b: string) => cosineDistance(await embedder.embed(a), await embedder.embed(b));

describe("HashingEmbedder", () => {
  it("returns a deterministic unit vector", async () => {
    const v = await embedder.embed(text("x is undefined"));
    expect(v).toHaveLength(EMBEDDING_DIMS);
    expect(Math.hypot(...v)).toBeCloseTo(1);
    expect(await embedder.embed(text("x is undefined"))).toEqual(v);
  });

  it("puts near-duplicate errors close together and unrelated ones far apart", async () => {
    const a = text("Cannot read properties of undefined (reading 'id')");
    const variant = text("Cannot read properties of undefined (reading 'name')");
    const minified = text("Cannot read properties of undefined (reading 'id')", "t");
    const other = embeddingText({ errorType: "TypeError", message: "Failed to fetch", frames: ["static/js/api.js:request"] });
    expect(await dist(a, variant)).toBeLessThan(0.2);
    expect(await dist(a, minified)).toBeLessThan(0.2);
    const sameSite = text("x.map is not a function");
    expect(await dist(a, other)).toBeGreaterThan(0.6);
    expect(await dist(a, sameSite)).toBeGreaterThan(0.6); // a different error at the same call site stays apart
  });
});
