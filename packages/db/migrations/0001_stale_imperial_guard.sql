CREATE TABLE "chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"file_path" text NOT NULL,
	"file_type" text NOT NULL,
	"language" text,
	"symbol_name" text,
	"symbol_kind" text,
	"start_line" integer NOT NULL,
	"end_line" integer NOT NULL,
	"content" text NOT NULL,
	"content_hash" text NOT NULL,
	"token_count" integer,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ingestion_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"repository_id" uuid NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"bull_job_id" text,
	"started_at" timestamp,
	"completed_at" timestamp,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repositories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"github_full_name" text NOT NULL,
	"github_url" text NOT NULL,
	"default_branch" text,
	"source_type" text DEFAULT 'manual_clone' NOT NULL,
	"installation_id" text,
	"last_synced_commit_sha" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"status_message" text,
	"file_count" integer,
	"chunk_count" integer,
	"indexed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ingestion_jobs" ADD CONSTRAINT "ingestion_jobs_repository_id_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repositories" ADD CONSTRAINT "repositories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunks_repo_idx" ON "chunks" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "chunks_repo_path_idx" ON "chunks" USING btree ("repository_id","file_path");--> statement-breakpoint
CREATE UNIQUE INDEX "chunks_unique_position" ON "chunks" USING btree ("repository_id","file_path","start_line");--> statement-breakpoint
CREATE INDEX "ingestion_jobs_repo_idx" ON "ingestion_jobs" USING btree ("repository_id");--> statement-breakpoint
CREATE INDEX "repositories_workspace_idx" ON "repositories" USING btree ("workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "repositories_workspace_name_unique" ON "repositories" USING btree ("workspace_id","github_full_name");