ALTER TABLE "context_packs" ALTER COLUMN "cost_usd" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "context_packs" ALTER COLUMN "cost_usd" DROP NOT NULL;