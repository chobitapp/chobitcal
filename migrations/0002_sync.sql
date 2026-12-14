ALTER TABLE accounts ADD COLUMN writable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE oauth_states ADD COLUMN write_account TEXT;

CREATE TABLE sync_state (
 owner TEXT PRIMARY KEY,
 admin TEXT NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 0,
 last_success INTEGER,
 last_result TEXT,
 lease TEXT,
 expires INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE blocks (
 owner TEXT NOT NULL,
 source TEXT NOT NULL,
 event TEXT NOT NULL,
 target TEXT NOT NULL,
 remote TEXT NOT NULL,
 marker TEXT NOT NULL,
 start INTEGER NOT NULL,
 end INTEGER NOT NULL,
 pending INTEGER NOT NULL DEFAULT 1,
 PRIMARY KEY(owner,source,event,target),
 UNIQUE(owner,target,remote)
);
