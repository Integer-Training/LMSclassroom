-- Learner mobile for the welcome text. Optional, UK mobile only, stored E.164 (+447XXXXXXXXX). Additive; no backfill.
-- Admin-only PII: never exposed on learner/tutor/public APIs, sessions, audit or logs. Idempotent.
ALTER TABLE "profile" ADD COLUMN IF NOT EXISTS "phone" varchar(16);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "profile" ADD CONSTRAINT "profile_phone_uk_mobile_check" CHECK ("profile"."phone" IS NULL OR "profile"."phone" ~ '^\+447\d{9}$');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
