export const migration002 = {
  version: 2,
  name: '002-session-archives',
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS session_archives (
        session_key TEXT PRIMARY KEY,
        archived INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const cols = new Set(
      db.prepare('PRAGMA table_info(session_prefs)').all().map((c) => String(c.name)),
    );
    if (!cols.has('model_explicit')) {
      db.exec('ALTER TABLE session_prefs ADD COLUMN model_explicit INTEGER NOT NULL DEFAULT 0;');
    }
    if (!cols.has('effort_explicit')) {
      db.exec('ALTER TABLE session_prefs ADD COLUMN effort_explicit INTEGER NOT NULL DEFAULT 0;');
    }
  },
};
