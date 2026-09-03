import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  DeterministicKnowledgeEmbeddingProvider,
  PHASE_NINE_EMBEDDING_DIMENSIONS,
  PHASE_NINE_EMBEDDING_MODEL_VERSION,
  validateKnowledgeEmbedding,
  type KnowledgeEmbeddingProvider,
} from "@durbash/knowledge";
import pg from "pg";

import { loadConfig, requireMigrationDatabaseUrl } from "../config/index.js";

const INDEX_BATCH_SIZE = 250;

interface ChunkEmbeddingIndexRow extends pg.QueryResultRow {
  workspace_id: string;
  chunk_id: string;
  content: string;
  embedding_dimensions: number | null;
  content_hash: string | null;
}

export interface KnowledgeEmbeddingIndexSummary {
  readonly scanned: number;
  readonly indexed: number;
  readonly existing: number;
}

/** Index every governed chunk in the exact Phase 9 embedding space.
 *
 * The caller owns the transaction and must have assumed durbash_owner. This
 * allows seeding to publish the policy snapshot and its deterministic vectors
 * atomically, while the standalone command keeps the same implementation.
 */
export async function indexKnowledgeEmbeddingsWithClient(
  client: pg.Client,
  provider: KnowledgeEmbeddingProvider = new DeterministicKnowledgeEmbeddingProvider(),
): Promise<KnowledgeEmbeddingIndexSummary> {
  await client.query(
    "SELECT pg_catalog.pg_advisory_xact_lock($1, $2)",
    [1_146_442_323, 1_342_374_921],
  );

  let cursorWorkspaceId: string | null = null;
  let cursorChunkId: string | null = null;
  let scanned = 0;
  let indexed = 0;
  let existing = 0;

  for (;;) {
    const result: pg.QueryResult<ChunkEmbeddingIndexRow> =
      await client.query<ChunkEmbeddingIndexRow>(
        `SELECT chunk.workspace_id::text AS workspace_id,
              chunk.chunk_id::text AS chunk_id,
              chunk.content,
              embedding.embedding_dimensions,
              embedding.content_hash
       FROM knowledge.chunks AS chunk
       LEFT JOIN knowledge.chunk_embeddings AS embedding
         ON embedding.workspace_id = chunk.workspace_id
        AND embedding.chunk_id = chunk.chunk_id
        AND embedding.embedding_model_version = $1
       WHERE $2::uuid IS NULL
          OR ROW(chunk.workspace_id, chunk.chunk_id) > ROW($2::uuid, $3::uuid)
       ORDER BY chunk.workspace_id, chunk.chunk_id
       LIMIT $4`,
        [
          PHASE_NINE_EMBEDDING_MODEL_VERSION,
          cursorWorkspaceId,
          cursorChunkId,
          INDEX_BATCH_SIZE,
        ],
      );
    if (result.rows.length === 0) break;

    for (const row of result.rows) {
      scanned += 1;
      const generated = await provider.embed({
        purpose: "CHUNK",
        text: row.content,
      });
      if (generated.kind !== "AVAILABLE") {
        throw new Error(
          `Knowledge chunk embedding unavailable: ${generated.failureCode}`,
        );
      }
      const { embedding } = generated;
      validateKnowledgeEmbedding(embedding, "CHUNK", row.content);
      if (
        embedding.modelVersion !== PHASE_NINE_EMBEDDING_MODEL_VERSION ||
        embedding.dimensions !== PHASE_NINE_EMBEDDING_DIMENSIONS
      ) {
        throw new Error(
          "Knowledge chunk embedding space does not match Phase 9",
        );
      }

      if (row.content_hash !== null) {
        if (
          row.content_hash !== embedding.contentHash ||
          row.embedding_dimensions !== embedding.dimensions
        ) {
          throw new Error(
            `Existing Knowledge embedding identity conflicts for ${row.workspace_id}:${row.chunk_id}`,
          );
        }
        existing += 1;
        continue;
      }

      const inserted = await client.query(
        `INSERT INTO knowledge.chunk_embeddings (
           workspace_id,
           chunk_id,
           embedding_model_version,
           embedding_dimensions,
           content_hash,
           embedding
         ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::public.vector(96))
         ON CONFLICT (workspace_id, chunk_id, embedding_model_version)
         DO NOTHING`,
        [
          row.workspace_id,
          row.chunk_id,
          embedding.modelVersion,
          embedding.dimensions,
          embedding.contentHash,
          serializeVector(embedding.values),
        ],
      );
      if (inserted.rowCount !== 1) {
        throw new Error(
          `Knowledge embedding was concurrently changed for ${row.workspace_id}:${row.chunk_id}`,
        );
      }
      indexed += 1;
    }

    const last: ChunkEmbeddingIndexRow | undefined = result.rows.at(-1);
    if (last === undefined) break;
    cursorWorkspaceId = last.workspace_id;
    cursorChunkId = last.chunk_id;
  }

  return { scanned, indexed, existing };
}

export async function indexKnowledgeEmbeddings(
  databaseUrl: string,
  provider?: KnowledgeEmbeddingProvider,
): Promise<KnowledgeEmbeddingIndexSummary> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL ROLE durbash_owner");
    const summary = await indexKnowledgeEmbeddingsWithClient(client, provider);
    await client.query("COMMIT");
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

function serializeVector(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

function isMain(): boolean {
  const entry = process.argv[1];
  return (
    entry !== undefined &&
    path.resolve(entry) === fileURLToPath(import.meta.url)
  );
}

if (isMain()) {
  const config = loadConfig();
  const summary = await indexKnowledgeEmbeddings(
    requireMigrationDatabaseUrl(config),
  );
  process.stdout.write(
    `Knowledge embedding index complete: ${summary.indexed} indexed, ${summary.existing} existing, ${summary.scanned} scanned\n`,
  );
}
