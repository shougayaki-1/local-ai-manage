export const schema = `
CREATE TABLE control(id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE TABLE windows(pool TEXT PRIMARY KEY, gate TEXT NOT NULL) STRICT;
CREATE TABLE holds(reservation TEXT PRIMARY KEY, attempt TEXT UNIQUE NOT NULL, task TEXT NOT NULL,
  repo TEXT NOT NULL, run TEXT, binding TEXT NOT NULL, budget TEXT NOT NULL, cost INTEGER NOT NULL CHECK(cost>=0),
  state TEXT NOT NULL CHECK(state IN ('held','used','unused')), created INTEGER NOT NULL,
  settled INTEGER, stop TEXT, release_hash TEXT, UNIQUE(repo, run)) STRICT;
CREATE UNIQUE INDEX held_task ON holds(task) WHERE state='held';
CREATE INDEX ceiling ON holds(budget,state);
CREATE TABLE units(reservation TEXT NOT NULL REFERENCES holds, pool TEXT NOT NULL REFERENCES windows,
  PRIMARY KEY(reservation, pool)) STRICT;
CREATE INDEX shared ON units(pool, reservation);
PRAGMA application_id=34001;
PRAGMA user_version=1;`;
