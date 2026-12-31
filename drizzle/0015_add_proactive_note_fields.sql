ALTER TABLE turns ADD COLUMN thread_id INTEGER;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN read_at INTEGER;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN closed_at INTEGER;
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN note_emotion TEXT;
