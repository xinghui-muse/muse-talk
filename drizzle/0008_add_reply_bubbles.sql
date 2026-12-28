ALTER TABLE turns ADD COLUMN bubbles TEXT;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN more_coming INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE openings ADD COLUMN bubbles TEXT;
--> statement-breakpoint
ALTER TABLE openings ADD COLUMN more_coming INTEGER NOT NULL DEFAULT 0;
