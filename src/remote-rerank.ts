/** OpenAI-compatible rerankers selected explicitly by an http[s] API-base#model URI. */
import { createHash } from "node:crypto";
import type { RerankDocument, RerankResult } from "./llm.js";
import { parseRemoteApiUri } from "./remote-embed.js";
import { postModelJson } from "./remote-http.js";

export type RemoteRerankOptions = {
  revision?: string;
  /** Environment variable NAME, never a credential value. Absent means keyless. */
  apiKeyEnv?: string;
};

/** Same shape as the embedding URI on purpose: one parser, two slots (models.embed / models.rerank). */
export function isRemoteRerankModel(uri: string): boolean {
  return /^https?:/i.test(uri);
}

export function copyRemoteRerankOptions(options: RemoteRerankOptions): Readonly<RemoteRerankOptions> {
  if (!options || typeof options !== "object" || Array.isArray(options)
    || Object.keys(options).some(key => !["revision", "apiKeyEnv"].includes(key))
    || (options.revision !== undefined && (typeof options.revision !== "string" || !options.revision.trim() || options.revision.length > 256 || /[\x00-\x1f\x7f]/.test(options.revision)))
    || (options.apiKeyEnv !== undefined && (typeof options.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(options.apiKeyEnv)))) {
    throw new Error("Invalid remote rerank options");
  }
  return Object.freeze({ revision: options.revision, apiKeyEnv: options.apiKeyEnv });
}

export const REMOTE_RERANK_MAX_DOCUMENTS = 1000;
/** Per-document ceiling, in step with the embedding client so one chunk cannot silently double. */
const MAX_DOC_BYTES = 64 * 1024;
const MAX_QUERY_BYTES = 64 * 1024;
/** Stay under the shared POST limit (2 MiB) with room for JSON framing. */
const MAX_REQUEST_BYTES = 1_500_000;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inputString(value: unknown, maxBytes: number, allowEmpty = false): value is string {
  return typeof value === "string" && (allowEmpty || value.length > 0)
    && value.isWellFormed() && Buffer.byteLength(value, "utf8") <= maxBytes;
}

/**
 * Scores every candidate with one OpenAI-style `POST {base}/rerank` call per
 * batch, and returns them sorted in qmd's rerank order.
 *
 * No model echo is required in the response: several providers (including
 * SiliconFlow) answer `{id, results, meta}` with no `model` field, so requiring
 * one would reject a perfectly good backend. What is required is that every
 * input index comes back exactly once with a finite score — a short list would
 * otherwise read as "these documents scored zero".
 */
export class RemoteReranker {
  private readonly endpoint: Readonly<{ apiBase: string; modelId: string }>;
  private readonly options: Readonly<RemoteRerankOptions>;
  readonly modelName: string;

  constructor(uri: string, options: RemoteRerankOptions = {}) {
    this.endpoint = parseRemoteApiUri(uri, "rerank");
    this.options = copyRemoteRerankOptions(options);
    const identity = JSON.stringify([
      this.endpoint.apiBase, this.endpoint.modelId, this.options.revision ?? "",
      "openai-rerank/relevance_score/top_n-all/v1",
    ]);
    this.modelName = `remote-openai-rerank:${createHash("sha256").update(identity).digest("hex")}`;
  }

  async rerank(query: string, documents: RerankDocument[], signal?: AbortSignal): Promise<RerankResult> {
    signal?.throwIfAborted();
    if (!inputString(query, MAX_QUERY_BYTES) || !Array.isArray(documents)) {
      throw new Error("Invalid remote rerank inputs");
    }
    if (documents.length > REMOTE_RERANK_MAX_DOCUMENTS) {
      throw new Error(`Remote rerank limit is ${REMOTE_RERANK_MAX_DOCUMENTS} documents per call; reduce candidateLimit (CLI -C)`);
    }
    // Snapshot every field and validate the whole call before any await/auth.
    const docs = documents.map(doc => {
      if (!doc) throw new Error("Invalid remote rerank inputs");
      const { file, text, title } = doc;
      if (!inputString(file, 4096) || !inputString(text, MAX_DOC_BYTES)
        || (title !== undefined && !inputString(title, 8192, true))) {
        throw new Error("Invalid remote rerank inputs");
      }
      return { file, text, title };
    });
    if (docs.length === 0) return { model: this.modelName, results: [] };

    const scores = new Array<number>(docs.length);
    let start = 0;
    while (start < docs.length) {
      const { end, batch } = this.takeBatch(query, docs, start);
      const body = await postModelJson(`${this.endpoint.apiBase}/rerank`, {
        model: this.endpoint.modelId,
        query,
        documents: batch.map(doc => doc.text),
        top_n: batch.length,
        return_documents: false,
      }, this.options.apiKeyEnv, signal);
      signal?.throwIfAborted();
      this.readScores(body, start, batch.length, scores);
      start = end;
    }
    return {
      model: this.modelName,
      results: docs
        .map((doc, index) => ({ file: doc.file, index, score: scores[index]! }))
        .sort((a, b) => b.score - a.score || a.index - b.index),
    };
  }

  /** Grow a batch until the encoded request would cross the byte budget. */
  private takeBatch(query: string, docs: { text: string }[], start: number): { end: number; batch: typeof docs } {
    const head = Buffer.byteLength(JSON.stringify({ model: this.endpoint.modelId, query, documents: [], top_n: docs.length, return_documents: false }), "utf8");
    let end = start;
    let bytes = head;
    while (end < docs.length) {
      const added = Buffer.byteLength(JSON.stringify(docs[end]!.text), "utf8") + 1;
      if (end > start && bytes + added > MAX_REQUEST_BYTES) break;
      bytes += added;
      end++;
    }
    return { end, batch: docs.slice(start, end) };
  }

  /** Every index in the batch exactly once, finite score; anything else fails closed. */
  private readScores(body: unknown, offset: number, count: number, out: number[]): void {
    const invalid = () => new Error("Invalid remote rerank response");
    if (!record(body) || !Array.isArray(body.results)) throw invalid();
    const seen = new Set<number>();
    for (const item of body.results) {
      if (!record(item) || typeof item.index !== "number" || !Number.isInteger(item.index)) throw invalid();
      if (item.index < 0 || item.index >= count || seen.has(item.index)) throw invalid();
      const score = item.relevance_score;
      if (typeof score !== "number" || !Number.isFinite(score)) throw invalid();
      seen.add(item.index);
      out[offset + item.index] = score;
    }
    if (seen.size !== count) throw invalid();
  }
}
