import { createHash } from "node:crypto";
import type { NormalizedEvent } from "./normalize.js";

export const EMBEDDING_DIMS = 256;

/** Pluggable so a semantic embedding model can replace the local one without touching clustering. */
export interface Embedder {
  embed(text: string): Promise<number[]>;
}

const tokens = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9_<>$]+/)
    .filter((t) => t.length > 1);

function bucket(feature: string): [number, number] {
  const h = createHash("md5").update(feature).digest();
  return [h.readUInt32LE(0) % EMBEDDING_DIMS, h[4]! & 1 ? 1 : -1];
}

/**
 * Local, deterministic embedding: signed feature hashing, L2-normalised. Message unigrams and bigrams carry
 * full weight; frame function names carry half, so a different error at the same call site stays apart.
 * No data leaves the process. Captures lexical similarity (same error, different variable or minified name).
 */
export class HashingEmbedder implements Embedder {
  embed(text: string): Promise<number[]> {
    const [head = "", ...frames] = text.split("\n");
    const v = new Array<number>(EMBEDDING_DIMS).fill(0);
    const add = (feature: string, weight: number) => {
      const [i, sign] = bucket(feature);
      v[i]! += sign * weight;
    };
    const t = tokens(head);
    t.forEach((w, i) => {
      add(w, 1);
      if (i > 0) add(`${t[i - 1]}_${w}`, 1);
    });
    for (const f of frames) add(`fn:${f.slice(f.lastIndexOf(":") + 1).toLowerCase()}`, 0.5);
    const norm = Math.hypot(...v) || 1;
    return Promise.resolve(v.map((x) => x / norm));
  }
}

/** First line: type and message. Following lines: one frame each. */
export const embeddingText = (e: Pick<NormalizedEvent, "errorType" | "message" | "frames">) =>
  [`${e.errorType} ${e.message}`, ...e.frames].join("\n");

export function cosineDistance(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return 1 - dot;
}
