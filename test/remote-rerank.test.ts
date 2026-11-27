import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, type CollectionConfig, type QMDStore } from "../src/index.js";
import { LlamaCpp, pullModels, setNodeLlamaCppModuleForTest } from "../src/llm.js";
import { RemoteReranker, isRemoteRerankModel } from "../src/remote-rerank.js";

const uri = "http://localhost:1234/v1#synthetic-rerank";
const embedUri = "http://localhost:1234/v1#synthetic-embed";
const roots: string[] = [];
const stores: QMDStore[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.QMD_TEST_RERANK_KEY;
  setNodeLlamaCppModuleForTest(null);
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type RerankBody = { model: string; query: string; documents: string[]; top_n: number; return_documents: boolean };

function mockFetch(handler: (url: string, body: RerankBody | Record<string, unknown>) => unknown) {
  const http = vi.spyOn(globalThis, "fetch");
  http.mockImplementation((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}"));
    return Response.json(handler(url, body));
  }) as typeof fetch);
  return http;
}

function docsFor(count: number) {
  return Array.from({ length: count }, (_, index) => ({ file: `${index}.md`, text: `document ${index}` }));
}

test("scores every document, sorts by score, and keeps the caller's file mapping", async () => {
  const http = mockFetch(() => ({
    id: "synthetic",
    results: [
      { index: 1, document: null, relevance_score: 0.9 },
      { index: 0, document: null, relevance_score: 0.2 },
    ],
  }));
  const client = new RemoteReranker(uri);
  const result = await client.rerank("stars", docsFor(2));
  expect(result.model).toBe(client.modelName);
  expect(result.results.map(r => [r.file, r.score, r.index])).toEqual([["1.md", 0.9, 1], ["0.md", 0.2, 0]]);
  const call = http.mock.calls[0]!;
  expect(String(call[0])).toBe("http://localhost:1234/v1/rerank");
  expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({
    model: "synthetic-rerank",
    query: "stars",
    documents: ["document 0", "document 1"],
    top_n: 2,
    return_documents: false,
  });
});

test("accepts SiliconFlow-style responses that carry no model echo", async () => {
  mockFetch(() => ({ results: [{ index: 0, relevance_score: 1 }, { index: 1, relevance_score: 0 }] }));
  const result = await new RemoteReranker(uri).rerank("q", docsFor(2));
  expect(result.results.map(r => r.score)).toEqual([1, 0]);
});

test("a short, duplicated, out-of-range, or non-finite score list fails closed instead of scoring zero", async () => {
  for (const body of [
    { results: [{ index: 0, relevance_score: 0.5 }] },                                   // short
    { results: [{ index: 0, relevance_score: 0.5 }, { index: 0, relevance_score: 0.6 }] }, // duplicate
    { results: [{ index: 0, relevance_score: 0.5 }, { index: 2, relevance_score: 0.6 }] }, // out of range
    { results: [{ index: 0, relevance_score: 0.5 }, { index: 1, relevance_score: Number.NaN }] },
    { results: [{ index: 0, relevance_score: 0.5 }, { index: 1 }] },
    { results: "nope" },
    {},
  ]) {
    mockFetch(() => body);
    await expect(new RemoteReranker(uri).rerank("q", docsFor(2))).rejects.toThrow("Invalid remote rerank response");
  }
});

test("declared credential is required before any request and never appears in the URL", async () => {
  const http = mockFetch(() => ({ results: [] }));
  await expect(new RemoteReranker(uri, { apiKeyEnv: "QMD_TEST_RERANK_KEY" }).rerank("q", docsFor(1)))
    .rejects.toThrow("Remote model credential unavailable");
  expect(http).not.toHaveBeenCalled();
  process.env.QMD_TEST_RERANK_KEY = "synthetic-key";
  mockFetch(() => ({ results: [{ index: 0, relevance_score: 0.4 }] }));
  await new RemoteReranker(uri, { apiKeyEnv: "QMD_TEST_RERANK_KEY" }).rerank("q", docsFor(1));
  const call = (globalThis.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]!;
  expect(String(call[0])).not.toContain("synthetic-key");
  expect((call[1] as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer synthetic-key");
});

test("large candidate sets are split by the request byte budget and merged back in order", async () => {
  const sizes: number[] = [];
  const http = mockFetch((_url, body) => {
    const documents = (body as RerankBody).documents;
    sizes.push(documents.length);
    return { results: documents.map((_text, index) => ({ index, relevance_score: 0.5 })) };
  });
  const docs = Array.from({ length: 40 }, (_, index) => ({ file: `${index}.md`, text: "x".repeat(50_000) }));
  const result = await new RemoteReranker(uri).rerank("q", docs);
  expect(http.mock.calls.length).toBeGreaterThan(1);
  expect(sizes.reduce((a, b) => a + b, 0)).toBe(40);
  expect(result.results).toHaveLength(40);
  expect(result.results.every(r => r.score === 0.5)).toBe(true);
});

test("the LLM session dispatches to the HTTP reranker and reports a stable model identity", async () => {
  setNodeLlamaCppModuleForTest({
    getLlama: vi.fn(() => { throw new Error("native loading forbidden"); }),
    resolveModelFile: vi.fn(() => { throw new Error("model download forbidden"); }),
    LlamaChatSession: class { async prompt(): Promise<string> { throw new Error("forbidden"); } },
    LlamaLogLevel: { error: 0 },
  });
  mockFetch(() => ({ results: [{ index: 0, relevance_score: 0.75 }] }));
  const llm = new LlamaCpp({ rerankModel: uri });
  try {
    expect(llm.rerankModelName).toMatch(/^remote-openai-rerank:[0-9a-f]{64}$/);
    const result = await llm.rerank("q", [{ file: "a.md", text: "alpha" }]);
    expect(result.results[0]!.score).toBe(0.75);
    expect(await pullModels([uri], { cacheDir: join(tmpdir(), "qmd-rerank-unused") })).toEqual([]);
  } finally { await llm.dispose(); }
});

test("model identity changes with base, model, or revision, and ignores the credential variable name", () => {
  const base = new RemoteReranker(uri).modelName;
  expect(base).toBe(new RemoteReranker(uri).modelName);
  expect(new RemoteReranker(uri, { apiKeyEnv: "QMD_TEST_RERANK_KEY" }).modelName).toBe(base);
  expect(new RemoteReranker(uri, { revision: "v2" }).modelName).not.toBe(base);
  expect(new RemoteReranker("http://localhost:1234/v2#synthetic-rerank").modelName).not.toBe(base);
  expect(new RemoteReranker("http://localhost:1234/v1#other").modelName).not.toBe(base);
  expect(isRemoteRerankModel(uri)).toBe(true);
  expect(isRemoteRerankModel("hf:org/repo/file.gguf")).toBe(false);
});

test("a store configured with HTTP embed + HTTP rerank scores through the network path and caches by identity", async () => {
  const root = mkdtempSync(join(tmpdir(), "qmd-rerank-store-"));
  roots.push(root);
  const dir = join(root, "docs");
  mkdirSync(dir);
  writeFileSync(join(dir, "stars.md"), "# Nebula\nA luminous cloud among distant stars.\n");
  writeFileSync(join(dir, "garden.md"), "# Garden\nGrowing carrots and cabbages.\n");
  mockFetch((url, body) => {
    if (url.endsWith("/embeddings")) {
      const count = ((body as { input: string[] }).input) ?? [];
      return { model: "synthetic-embed", data: count.map((_t, index) => ({ index, embedding: [1, index] })) };
    }
    const documents = (body as RerankBody).documents;
    // Garden wins the rerank even though the vectors are identical: only the
    // rerank stage decides, so a passing order proves the stage actually ran.
    return { results: documents.map((text, index) => ({ index, relevance_score: /Garden/.test(text) ? 0.9 : 0.1 })) };
  });
  const config: CollectionConfig = {
    collections: { docs: { path: dir, pattern: "**/*.md" } },
    models: { embed: embedUri, embedOptions: { dimensions: 2 }, rerank: uri },
  };
  const store = await createStore({ dbPath: join(root, "index.sqlite"), config });
  stores.push(store);
  await store.update();
  await store.embed();
  expect(store.internal.llm!.rerankModelName).toMatch(/^remote-openai-rerank:/);
  const results = await store.search({ queries: [{ type: "vec", query: "green things" }] });
  expect(results[0]?.file ?? results[0]?.displayPath).toMatch(/garden/);
});
