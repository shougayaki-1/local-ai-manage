// Single creation-time display manifest. No import of operator state and
// no commands, queue mutation, approval writes, or telemetry writer port.
export const displaySchema = `
CREATE TABLE display_catalog(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE TRIGGER immutable_catalog BEFORE UPDATE ON display_catalog
  BEGIN SELECT RAISE(ABORT,'immutable_catalog'); END;
CREATE TRIGGER retain_catalog BEFORE DELETE ON display_catalog
  BEGIN SELECT RAISE(ABORT,'retain_catalog'); END;
PRAGMA application_id=41001;`;

// The operation harness is a third, isolated catalog (not a migration).
// Raw login material, prompts and arbitrary UI fields never enter these rows.
export const controlSchema = `
CREATE TABLE route_facts(id INTEGER PRIMARY KEY, payload TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE TABLE review_assets(attempt TEXT PRIMARY KEY REFERENCES attempts, payload TEXT NOT NULL) STRICT;
CREATE TRIGGER immutable_asset BEFORE UPDATE ON review_assets BEGIN SELECT RAISE(ABORT,'immutable_asset'); END;
CREATE TRIGGER retain_asset BEFORE DELETE ON review_assets BEGIN SELECT RAISE(ABORT,'retain_asset'); END;
CREATE TABLE review_facts(id INTEGER PRIMARY KEY, attempt TEXT NOT NULL REFERENCES attempts,
  payload TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE INDEX last_review ON review_facts(attempt,id);
CREATE TRIGGER immutable_route BEFORE UPDATE ON route_facts BEGIN SELECT RAISE(ABORT,'immutable_route'); END;
CREATE TRIGGER retain_route BEFORE DELETE ON route_facts BEGIN SELECT RAISE(ABORT,'retain_route'); END;
CREATE TRIGGER immutable_review BEFORE UPDATE ON review_facts BEGIN SELECT RAISE(ABORT,'immutable_review'); END;
CREATE TRIGGER retain_review BEFORE DELETE ON review_facts BEGIN SELECT RAISE(ABORT,'retain_review'); END;
PRAGMA application_id=41002;`;
