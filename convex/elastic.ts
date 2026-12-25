// Elasticsearch memory index (lib/elastic.ts): one-time setup and backfill, run by hand.
//   npx convex run elastic:setup      creates the index (safe to re-run; {"reset": true} recreates it and wipes it)
//   npx convex run elastic:backfill   copies every embedded message from Convex into Elastic
import { v } from "convex/values";
import { internalAction, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { bulkIndex, es, INDEX, MAPPING, MessageDoc } from "./lib/elastic";

export const setup = internalAction({
  args: { reset: v.optional(v.boolean()) },
  handler: async (_ctx, { reset }) => {
    if (reset) await es("DELETE", `/${INDEX}`, undefined, true);
    if (await es("GET", `/${INDEX}`, undefined, true)) return `${INDEX} exists`;
    await es("PUT", `/${INDEX}`, MAPPING);
    return `${INDEX} created`;
  },
});

export const messagePage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("messages").paginate({ cursor, numItems: 100 });
    const docs: MessageDoc[] = page.page.flatMap((m) =>
      m.embedding
        ? [{ messageId: m._id, userId: m.userId, role: m.role, channel: m.channel, text: m.text, createdAt: m._creationTime, embedding: m.embedding }]
        : [],
    );
    return { docs, skipped: page.page.length - docs.length, cursor: page.continueCursor, isDone: page.isDone };
  },
});

export const backfill = internalAction({
  args: {},
  handler: async (ctx) => {
    let cursor: string | null = null;
    let indexed = 0;
    let skipped = 0;
    for (;;) {
      const page: { docs: MessageDoc[]; skipped: number; cursor: string; isDone: boolean } = await ctx.runQuery(internal.elastic.messagePage, { cursor });
      indexed += await bulkIndex(page.docs);
      skipped += page.skipped;
      if (page.isDone) break;
      cursor = page.cursor;
    }
    return { indexed, skippedWithoutEmbedding: skipped };
  },
});
