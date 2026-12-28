CREATE TABLE openings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  local_hour INTEGER NOT NULL,
  local_minute INTEGER NOT NULL,
  timezone TEXT,
  dispatched INTEGER NOT NULL DEFAULT 0,
  segments TEXT,
  replied_at INTEGER,
  error TEXT
);
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN kind text NOT NULL DEFAULT 'turn';
--> statement-breakpoint
ALTER TABLE turns ADD COLUMN opening_id integer;
--> statement-breakpoint
CREATE UNIQUE INDEX turns_opening_id_unique ON turns (opening_id);
