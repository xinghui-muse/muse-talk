CREATE TABLE desire_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  changes TEXT NOT NULL,
  snapshot TEXT NOT NULL
);
