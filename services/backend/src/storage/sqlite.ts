import { SQLiteError, type Database } from 'bun:sqlite';

export function configureSqlite(db: Database): void {
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA synchronous = FULL');
  } catch (error) {
    db.close();
    if (error instanceof SQLiteError && (error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED')) {
      throw new Error('SQLITE_JOURNAL_MODE_BUSY', { cause: error });
    }
    throw error;
  }
}
