ALTER TABLE turns ADD COLUMN voice_state TEXT;
--> statement-breakpoint
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE voice_segments (
  turn_id INTEGER NOT NULL,
  idx INTEGER NOT NULL,
  blob_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (turn_id, idx)
);
