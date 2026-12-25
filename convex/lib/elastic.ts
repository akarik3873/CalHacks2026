// Elasticsearch (Serverless) for chat memory: every message is indexed with the Jina embedding we already store in Convex,
// and memory search is hybrid: BM25 + kNN on that embedding, fused with RRF, then reranked by Elastic's hosted Jina reranker.
// Used by the pipeline (convex/pipeline.ts); off when ELASTICSEARCH_URL is unset, and the pipeline then uses Convex vector search.
import { env } from "./env";
import { EMBEDDING_DIMS } from "../schema";

export const INDEX = "health-messages";
const RERANKER = ".jina-reranker-v3";
// Below this reranker score a past message isn't about the new one. Measured on our chats: related messages score
// about 1.0-1.35, unrelated ones 0.94-0.99. Filtered here: the retriever's own min_score dropped every hit on Serverless.
export const MIN_RERANK_SCORE = 1.0;

export const elasticOn = () => !!process.env.ELASTICSEARCH_URL;

export const MAPPING = {
  mappings: {
    dynamic: "strict",
    properties: {
      "@timestamp": { type: "date" },
      message_id: { type: "keyword" },
      user_id: { type: "keyword" },
      role: { type: "keyword" },
      channel: { type: "keyword" },
      text: { type: "text" },
      embedding: { type: "dense_vector", dims: EMBEDDING_DIMS, similarity: "cosine" },
    },
  },
};

export type MessageDoc = { messageId: string; userId: string; role: string; channel: string; text: string; createdAt: number; embedding: number[] };

export async function es(method: string, path: string, body?: unknown, allow404 = false) {
  const res = await fetch(`${env("ELASTICSEARCH_URL").replace(/\/$/, "")}${path}`, {
    method,
    headers: { Authorization: `ApiKey ${env("ELASTICSEARCH_API_KEY")}`, "Content-Type": typeof body === "string" ? "application/x-ndjson" : "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  if (allow404 && res.status === 404) return null;
  if (!res.ok) throw new Error(`Elastic ${method} ${path} ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

const source = (m: MessageDoc) => ({
  "@timestamp": new Date(m.createdAt).toISOString(),
  message_id: m.messageId,
  user_id: m.userId,
  role: m.role,
  channel: m.channel,
  text: m.text,
  embedding: m.embedding,
});

// The message id is the document id, so indexing again just replaces it.
export const indexMessage = (m: MessageDoc) => es("PUT", `/${INDEX}/_doc/${encodeURIComponent(m.messageId)}`, source(m));

export async function bulkIndex(messages: MessageDoc[]) {
  if (!messages.length) return 0;
  const lines = messages.flatMap((m) => [JSON.stringify({ index: { _index: INDEX, _id: m.messageId } }), JSON.stringify(source(m))]);
  const res = await es("POST", "/_bulk", lines.join("\n") + "\n");
  if (res.errors) throw new Error(`Elastic bulk: ${JSON.stringify(res.items.find((i: any) => i.index?.error)?.index.error).slice(0, 300)}`);
  return messages.length;
}

// The user's past messages (older than `before`) most related to `text`, best first: message ids.
export async function searchMemory(opts: { userId: string; text: string; embedding: number[]; before: number; size: number }) {
  const filter = [{ term: { user_id: opts.userId } }, { range: { "@timestamp": { lt: new Date(opts.before).toISOString() } } }];
  const res = await es("POST", `/${INDEX}/_search`, {
    size: opts.size,
    _source: ["message_id"],
    retriever: {
      text_similarity_reranker: {
        retriever: {
          rrf: {
            retrievers: [
              { standard: { query: { bool: { must: { match: { text: opts.text } }, filter } } } },
              { knn: { field: "embedding", query_vector: opts.embedding, k: 10, num_candidates: 50, filter } },
            ],
            rank_window_size: 20,
          },
        },
        field: "text",
        inference_id: RERANKER,
        inference_text: opts.text,
        rank_window_size: 20,
      },
    },
  });
  return (res.hits?.hits ?? []).filter((h: any) => h._score >= MIN_RERANK_SCORE).map((h: any) => h._source.message_id as string);
}
