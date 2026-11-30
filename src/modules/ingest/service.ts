import type { Metrics } from "../../lib/metrics.js";
import type { IngestResult, IssueRepository } from "../issues/repository.js";
import { embeddingText, type Embedder } from "./embed.js";
import { normalizeEvent } from "./normalize.js";
import type { SentryEvent } from "./sentry.js";

/** Normalises a Sentry event, embeds it and assigns it to an issue. No HTTP here. */
export class IngestService {
  constructor(
    private readonly issues: Pick<IssueRepository, "ingest">,
    private readonly embedder: Embedder,
    private readonly opts: { userHashSalt: string; maxDistance: number; hintsEnabled: boolean },
    private readonly metrics: Metrics,
  ) {}

  async ingest(event: SentryEvent): Promise<IngestResult> {
    const normalized = normalizeEvent(event, this.opts.userHashSalt);
    const embedding = await this.embedder.embed(embeddingText(normalized));
    const result = await this.issues.ingest(normalized, embedding, {
      maxDistance: this.opts.maxDistance,
      hintsEnabled: this.opts.hintsEnabled,
    });
    this.metrics.ingested.inc({ outcome: result.status });
    return result;
  }
}
