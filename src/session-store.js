'use strict';

/**
 * SQLite-backed express-session store (pakai better-sqlite3 yang sudah ada).
 *
 * Tanpa ini express-session pakai MemoryStore: semua sesi hilang setiap
 * server restart, jadi pengguna /book ter-logout terus tiap deploy.
 */

const session = require('express-session');

const Store = session.Store;

class SqliteSessionStore extends Store {
  /**
   * @param {{ db: import('better-sqlite3').Database, table?: string, pruneIntervalMs?: number }} opts
   */
  constructor({ db, table = 'sessions', pruneIntervalMs = 60 * 60 * 1000 } = {}) {
    super();
    if (!db) throw new Error('SqliteSessionStore: db is required');
    this.db = db;
    this.table = table;

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        sid        TEXT PRIMARY KEY,
        data       TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ${this.table}_expires_idx
        ON ${this.table}(expires_at);
    `);

    this._get = this.db.prepare(
      `SELECT data, expires_at FROM ${this.table} WHERE sid = ?`
    );
    this._set = this.db.prepare(
      `INSERT INTO ${this.table} (sid, data, expires_at)
       VALUES (?, ?, ?)
       ON CONFLICT(sid) DO UPDATE SET data = excluded.data,
                                      expires_at = excluded.expires_at`
    );
    this._destroy = this.db.prepare(`DELETE FROM ${this.table} WHERE sid = ?`);
    this._touch = this.db.prepare(
      `UPDATE ${this.table} SET expires_at = ? WHERE sid = ?`
    );
    this._prune = this.db.prepare(
      `DELETE FROM ${this.table} WHERE expires_at <= ?`
    );
    this._all = this.db.prepare(
      `SELECT sid, data FROM ${this.table} WHERE expires_at > ?`
    );
    this._count = this.db.prepare(
      `SELECT COUNT(*) AS c FROM ${this.table} WHERE expires_at > ?`
    );
    this._clear = this.db.prepare(`DELETE FROM ${this.table}`);

    this.prune();
    if (pruneIntervalMs > 0) {
      this._timer = setInterval(() => {
        try {
          this.prune();
        } catch (_) {
          /* jangan crash server karena housekeeping */
        }
      }, pruneIntervalMs);
      if (this._timer.unref) this._timer.unref();
    }
  }

  /** Expiry sesi dalam epoch ms — fallback ke 24 jam kalau cookie tanpa maxAge. */
  _expiryOf(sess) {
    const cookie = sess && sess.cookie;
    if (cookie) {
      if (cookie.expires) {
        const t = new Date(cookie.expires).getTime();
        if (Number.isFinite(t)) return t;
      }
      if (Number.isFinite(Number(cookie.maxAge))) {
        return Date.now() + Number(cookie.maxAge);
      }
    }
    return Date.now() + 24 * 60 * 60 * 1000;
  }

  prune() {
    this._prune.run(Date.now());
  }

  get(sid, cb) {
    try {
      const row = this._get.get(sid);
      if (!row) return cb(null, null);
      if (Number(row.expires_at) <= Date.now()) {
        this._destroy.run(sid);
        return cb(null, null);
      }
      return cb(null, JSON.parse(row.data));
    } catch (err) {
      return cb(err);
    }
  }

  set(sid, sess, cb) {
    try {
      this._set.run(sid, JSON.stringify(sess), this._expiryOf(sess));
      return cb ? cb(null) : undefined;
    } catch (err) {
      return cb ? cb(err) : undefined;
    }
  }

  touch(sid, sess, cb) {
    try {
      this._touch.run(this._expiryOf(sess), sid);
      return cb ? cb(null) : undefined;
    } catch (err) {
      return cb ? cb(err) : undefined;
    }
  }

  destroy(sid, cb) {
    try {
      this._destroy.run(sid);
      return cb ? cb(null) : undefined;
    } catch (err) {
      return cb ? cb(err) : undefined;
    }
  }

  all(cb) {
    try {
      const rows = this._all.all(Date.now());
      return cb(null, rows.map((r) => JSON.parse(r.data)));
    } catch (err) {
      return cb(err);
    }
  }

  length(cb) {
    try {
      return cb(null, this._count.get(Date.now()).c);
    } catch (err) {
      return cb(err);
    }
  }

  clear(cb) {
    try {
      this._clear.run();
      return cb ? cb(null) : undefined;
    } catch (err) {
      return cb ? cb(err) : undefined;
    }
  }
}

module.exports = { SqliteSessionStore };
