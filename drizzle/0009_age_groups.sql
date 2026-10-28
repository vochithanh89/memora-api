ALTER TABLE "learner_profiles" ADD COLUMN "age_group" text;--> statement-breakpoint
ALTER TABLE "library_decks" ADD COLUMN "age_groups" text[] DEFAULT '{}'::text[] NOT NULL;