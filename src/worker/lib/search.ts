import { activityOfVector, embed, vectorsEnabled } from "../ai";

export interface Hit {
  object_type: string;
  object_id: string;
  title: string;
  snippet: string;
  target: string | null;
  /** Custom-object records: the object's name ("Project"). */
  kind?: string | null;
  match: "keyword" | "semantic" | "both";
}

const MIN_SEMANTIC_SCORE = 0.6;

/**
 * Hybrid search: SQLite full-text (exact words, prefixes) merged with
 * Vectorize semantic search over emails and notes (meaning). Results are
 * combined with reciprocal rank fusion. Semantic search is skipped when AI
 * isn't configured or the query is too short to carry meaning.
 */
export async function hybridSearch(
  env: Env,
  workspaceId: string,
  q: string,
  limit = 20,
  viewer?: { userId: string; isAdmin: boolean },
): Promise<Hit[]> {
  const stub = env.WORKSPACE.getByName(workspaceId);
  const keywordPromise = stub.search(q, limit, viewer).then((rows) => rows.map((h) => ({ ...(h as unknown as Omit<Hit, "match">), match: "keyword" as const })));
  if (!vectorsEnabled(env) || q.trim().length < 4 || (viewer && !viewer.isAdmin)) return keywordPromise;

  const semanticPromise = (async (): Promise<Hit[]> => {
    try {
      const [vector] = await embed(env, [q.slice(0, 500)]);
      const res = await env.VECTORS.query(vector, { topK: 20, filter: { ws: workspaceId }, returnMetadata: "none" });
      const ids = [...new Set(res.matches.filter((m) => m.score >= MIN_SEMANTIC_SCORE).map((m) => activityOfVector(m.id)))].slice(0, limit);
      if (!ids.length) return [];
      const resolved = (await stub.resolveActivities(ids)) as unknown as Record<string, unknown>[];
      return resolved.map((a) => ({
        object_type: "activities",
        object_id: a.id as string,
        title: (a.subject as string) || "",
        snippet: (a.snippet as string) ?? "",
        target: (a.target as string) ?? null,
        match: "semantic" as const,
      }));
    } catch (err) {
      // Semantic search is best-effort; keyword results still return.
      console.error(JSON.stringify({ level: "warn", where: "semantic-search", error: String(err).slice(0, 200) }));
      return [];
    }
  })();

  const [keyword, semantic] = await Promise.all([keywordPromise, semanticPromise]);

  const score = new Map<string, { hit: Hit; score: number }>();
  const add = (list: Hit[]) =>
    list.forEach((h, rank) => {
      const key = `${h.object_type}:${h.object_id}`;
      const cur = score.get(key);
      const s = 1 / (60 + rank);
      if (cur) score.set(key, { hit: { ...cur.hit, match: "both" }, score: cur.score + s });
      else score.set(key, { hit: h, score: s });
    });
  add(keyword);
  add(semantic);
  return [...score.values()].sort((a, b) => b.score - a.score).slice(0, limit).map((x) => x.hit);
}
