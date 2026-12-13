// Single creation-time display manifest. No import of operator state and
// no commands, queue mutation, approval writes, or telemetry writer port.
export const displaySchema = `
CREATE TABLE display_catalog(id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL, high INTEGER NOT NULL) STRICT;
CREATE TRIGGER immutable_catalog BEFORE UPDATE ON display_catalog
  BEGIN SELECT RAISE(ABORT,'immutable_catalog'); END;
CREATE TRIGGER retain_catalog BEFORE DELETE ON display_catalog
  BEGIN SELECT RAISE(ABORT,'retain_catalog'); END;
PRAGMA application_id=41001;`;
