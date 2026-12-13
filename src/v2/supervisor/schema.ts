export const schema = `
CREATE TABLE launches(attempt TEXT PRIMARY KEY, repo TEXT NOT NULL, run TEXT NOT NULL,
  state TEXT NOT NULL, UNIQUE(repo,run)) STRICT;
CREATE TABLE deliveries(position INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  attempt TEXT NOT NULL REFERENCES launches(attempt), payload TEXT NOT NULL,
  ack INTEGER NOT NULL DEFAULT 0 CHECK(ack IN (0,1))) STRICT;
CREATE INDEX history ON deliveries(attempt,position);
CREATE INDEX pending ON deliveries(attempt,position) WHERE ack=0;
PRAGMA application_id=32001;
PRAGMA user_version=1;`;
