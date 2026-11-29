CREATE TABLE "account_candidates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"profile_id" text NOT NULL,
	"platform" text NOT NULL,
	"handle" text NOT NULL,
	"url" text NOT NULL,
	"display_name" text,
	"bio" text,
	"evidence" text NOT NULL,
	"status" text DEFAULT 'possible' NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_candidates_uq" UNIQUE("profile_id","platform","handle")
);
--> statement-breakpoint
ALTER TABLE "account_candidates" ADD CONSTRAINT "account_candidates_profile_id_profiles_ig_user_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."profiles"("ig_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "account_candidates" ENABLE ROW LEVEL SECURITY;
