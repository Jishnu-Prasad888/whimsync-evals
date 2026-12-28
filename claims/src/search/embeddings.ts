/** Embeddings cached on disk, so only the first run of a corpus calls the API. */
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pool, withRetry } from "../gemini";
import type { Embedder } from "../runner";

/** Regenerable files (gitignored). */
const CACHE = join(import.meta.dir, "../../.cache");
const BATCH_SIZE = 100;
const CONCURRENCY = 4;

export async function embedCached(
  texts: string[],
  embed: Embedder,
  model: string,
  path = join(CACHE, "embeddings.sqlite"),
): Promise<Map<string, number[]>> {
  mkdirSync(CACHE, { recursive: true });
  const cache = new Database(path);
  try {
    cache.run(
      "CREATE TABLE IF NOT EXISTS embeddings (model TEXT, text TEXT, vector BLOB, PRIMARY KEY (model, text))",
    );
    const read = cache.query<{ vector: Uint8Array }, [string, string]>(
      "SELECT vector FROM embeddings WHERE model = ? AND text = ?",
    );
    const write = cache.query("INSERT OR REPLACE INTO embeddings VALUES (?, ?, ?)");

    const vectors = new Map<string, number[]>();
    const missing: string[] = [];
    for (const text of new Set(texts)) {
      const row = read.get(model, text);
      // slice() copies the bytes to an aligned buffer
      if (row) vectors.set(text, [...new Float32Array(row.vector.slice().buffer)]);
      else missing.push(text);
    }
    const batches = Array.from({ length: Math.ceil(missing.length / BATCH_SIZE) }, (_, i) =>
      missing.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
    );
    await pool(batches, CONCURRENCY, async (batch) => {
      const { value } = await withRetry(() => embed(batch), { maxRetries: 5 });
      batch.forEach((text, i) => {
        const vector = value[i] as number[];
        vectors.set(text, vector);
        write.run(model, text, new Uint8Array(new Float32Array(vector).buffer));
      });
    });
    return vectors;
  } finally {
    cache.close();
  }
}
