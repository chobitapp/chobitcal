CREATE TABLE oauth_states (
 state TEXT PRIMARY KEY,
 verifier TEXT NOT NULL,
 purpose TEXT NOT NULL CHECK(purpose IN ('login','connect')),
 session_hash TEXT,
 expires INTEGER NOT NULL
);
CREATE TABLE sessions (
 hash TEXT PRIMARY KEY,
 owner TEXT NOT NULL,
 email TEXT NOT NULL,
 expires INTEGER NOT NULL
);
CREATE TABLE accounts (
 owner TEXT NOT NULL,
 id TEXT NOT NULL,
 email TEXT NOT NULL,
 ciphertext TEXT NOT NULL,
 source INTEGER NOT NULL DEFAULT 0 CHECK(source IN (0,1)),
 target INTEGER NOT NULL DEFAULT 0 CHECK(target IN (0,1)),
 PRIMARY KEY(owner,id)
);
