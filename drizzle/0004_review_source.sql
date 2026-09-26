CREATE TYPE "public"."review_source" AS ENUM('flashcard', 'quiz');--> statement-breakpoint
ALTER TABLE "review_logs" ADD COLUMN "source" "review_source" DEFAULT 'flashcard' NOT NULL;