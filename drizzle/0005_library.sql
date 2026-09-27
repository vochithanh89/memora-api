CREATE TABLE "library_cards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"library_deck_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"word" text NOT NULL,
	"meaning" text NOT NULL,
	"ipa" text,
	"part_of_speech" text,
	"example" text
);
--> statement-breakpoint
CREATE TABLE "library_decks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"level" text NOT NULL,
	"topic" text NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"card_count" integer DEFAULT 0 NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "library_decks_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "decks" ADD COLUMN "source_library_deck_id" uuid;--> statement-breakpoint
ALTER TABLE "library_cards" ADD CONSTRAINT "library_cards_library_deck_id_library_decks_id_fk" FOREIGN KEY ("library_deck_id") REFERENCES "public"."library_decks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "library_cards_library_deck_id_position_index" ON "library_cards" USING btree ("library_deck_id","position");--> statement-breakpoint
CREATE INDEX "library_decks_level_sort_order_index" ON "library_decks" USING btree ("level","sort_order");--> statement-breakpoint
ALTER TABLE "decks" ADD CONSTRAINT "decks_source_library_deck_id_library_decks_id_fk" FOREIGN KEY ("source_library_deck_id") REFERENCES "public"."library_decks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "decks_user_id_source_library_deck_id_index" ON "decks" USING btree ("user_id","source_library_deck_id");