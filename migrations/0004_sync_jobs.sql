-- Only active jobs exist. Queue messages carry the opaque id and expected cursor.
CREATE TABLE sync_jobs (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL UNIQUE REFERENCES sync_state(owner),
  automatic INTEGER NOT NULL,
  total INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  updated INTEGER NOT NULL
);
CREATE TABLE sync_chunks (
  job TEXT NOT NULL REFERENCES sync_jobs(id) ON DELETE CASCADE,
  cursor INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY(job,cursor)
);
