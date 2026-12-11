import { SQLiteError, type Database } from 'bun:sqlite';

export function configureSqlite(db: Database): void {
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    // The pragma answers with the mode in effect. SQLite may keep the old one without an error,
    // so check it: an in-memory database reports `memory`, every file must report `delete`.
    const mode = (db.query('PRAGMA journal_mode = DELETE').get() as { journal_mode?: string } | null)?.journal_mode?.toLowerCase();
    if (mode !== 'delete' && mode !== 'memory') throw new Error('SQLITE_JOURNAL_MODE_UNCHANGED');
    db.exec('PRAGMA synchronous = FULL');
  } catch (error) {
    db.close();
    if (error instanceof SQLiteError && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
      throw new Error('SQLITE_JOURNAL_MODE_BUSY', { cause: error });
    }
    throw error;
  }
}
