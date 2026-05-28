-- MUST come before any vector column / index
CREATE EXTENSION IF NOT EXISTS vector;
--> statement-breakpoint

ALTER TABLE "chunks" ADD COLUMN "embedding" vector(1024);--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embedded_at" timestamp;--> statement-breakpoint

-- Generated tsvector column for full-text search (managed via raw SQL — Drizzle can't express generated columns)
ALTER TABLE "chunks" ADD COLUMN "fts_vector" tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(symbol_name, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(file_path, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(content, '')), 'C')
  ) STORED;--> statement-breakpoint

-- Fast scan for chunks needing embedding
CREATE INDEX "chunks_unembedded_idx" ON "chunks" ("repository_id") WHERE "embedded_at" IS NULL;
