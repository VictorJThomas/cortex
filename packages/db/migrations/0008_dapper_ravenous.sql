CREATE TABLE "context_packs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"strategy" text NOT NULL,
	"task" text NOT NULL,
	"scope" jsonb NOT NULL,
	"config" jsonb NOT NULL,
	"items" jsonb NOT NULL,
	"excluded" jsonb NOT NULL,
	"tokens" integer NOT NULL,
	"latency_ms" integer NOT NULL,
	"cost_usd" double precision DEFAULT 0 NOT NULL,
	"degraded" text[] DEFAULT '{}' NOT NULL,
	"verdict" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"path" text NOT NULL,
	"file_type" text NOT NULL,
	"language" text,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"size" integer NOT NULL,
	"mtime_ms" double precision,
	"source_ref" text,
	"indexed_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "chunks_unique_position";--> statement-breakpoint
ALTER TABLE "repositories" ALTER COLUMN "github_full_name" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "repositories" ALTER COLUMN "github_url" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "document_id" uuid;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "part" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embed_model" text;--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "embed_hash" text;--> statement-breakpoint
ALTER TABLE "eval_examples" ADD COLUMN "golden_anchors" jsonb;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "name" text;--> statement-breakpoint
-- Existing sources take their GitHub name; (workspace_id, github_full_name) is already unique.
UPDATE "repositories" SET "name" = "github_full_name";--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "kind" text DEFAULT 'github' NOT NULL;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "root_path" text;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "embed_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "last_synced_at" timestamp;--> statement-breakpoint
ALTER TABLE "repositories" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "context_packs" ADD CONSTRAINT "context_packs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "context_packs_workspace_idx" ON "context_packs" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "documents_repo_path_unique" ON "documents" USING btree ("repository_id","path");--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunks_document_idx" ON "chunks" USING btree ("document_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repositories_workspace_source_name_unique" ON "repositories" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "chunks_unique_position" ON "chunks" USING btree ("repository_id","file_path","start_line","part");