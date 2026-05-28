-- Run AFTER first full embedding backfill (not before — HNSW on empty table performs poorly).
-- Execute via psql against local and prod (Neon) once demo repos are embedded.

CREATE INDEX IF NOT EXISTS chunks_embedding_hnsw_idx ON chunks
  USING hnsw (embedding vector_cosine_ops) WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS chunks_fts_idx ON chunks USING gin (fts_vector);

-- Verify index usage:
-- EXPLAIN ANALYZE SELECT ... FROM chunks ORDER BY embedding <=> '[...]' LIMIT 20;
-- Should show: Index Scan using chunks_embedding_hnsw_idx
