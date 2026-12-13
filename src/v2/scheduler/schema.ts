// A fresh, opt-in installation only. Never enlarge the accepted catalog of an
// existing 25001, 32001 or 34001 file. Retain their exact tables and indexes.
export const schedulerSchema = `
CREATE TABLE scheduler(id INTEGER PRIMARY KEY CHECK(id=1), policy TEXT NOT NULL,
  paused INTEGER NOT NULL CHECK(paused IN(0,1)), high INTEGER NOT NULL CHECK(high>=0)) STRICT;
CREATE TABLE repositories(repo TEXT PRIMARY KEY REFERENCES ownership,
  status TEXT NOT NULL CHECK(status IN ('enabled','disabled','paused'))) STRICT;
CREATE TABLE dispatches(seq INTEGER PRIMARY KEY, repo TEXT NOT NULL REFERENCES repositories,
  issue TEXT NOT NULL, worktree TEXT NOT NULL, worker TEXT NOT NULL,
  provider TEXT NOT NULL, local INTEGER NOT NULL CHECK(local IN(0,1)),
  attempt TEXT NOT NULL UNIQUE REFERENCES attempts, reservation TEXT NOT NULL UNIQUE REFERENCES reservations,
  fence TEXT NOT NULL UNIQUE, intent TEXT NOT NULL, cause TEXT NOT NULL, evidence TEXT,
  active INTEGER NOT NULL CHECK(active IN(0,1))) STRICT;
CREATE UNIQUE INDEX live_repository ON dispatches(repo) WHERE active=1;
CREATE UNIQUE INDEX live_issue ON dispatches(issue) WHERE active=1;
CREATE UNIQUE INDEX live_worktree ON dispatches(worktree) WHERE active=1;
CREATE UNIQUE INDEX live_worker ON dispatches(worker) WHERE active=1;
CREATE INDEX dispatch_fair ON dispatches(repo,seq);
CREATE INDEX dispatch_slots ON dispatches(provider,local) WHERE active=1;
CREATE INDEX dispatch_warnings ON deliveries(attempt,position)
  WHERE json_extract(payload,'$.report.outcome.error.kind') IN ('quota_limited','billing_blocked');
CREATE TABLE scheduler_controls(id INTEGER PRIMARY KEY, repo TEXT, command TEXT NOT NULL, audit TEXT NOT NULL) STRICT;
PRAGMA application_id=36001;
PRAGMA user_version=1;`;
