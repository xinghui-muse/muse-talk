CREATE TABLE voice_cache (
  text_hash TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  blob_key TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
