'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * PinCache — small JSON-on-disk cache so we can show the user the PIN value
 * they chose when they created the temp password. Tuya's list endpoint does
 * NOT return the password value back (by design), so without this cache the
 * UI couldn't render the digits.
 *
 * Data shape:
 *   { byId: { "<password_id>": { password: "1234567", name, created_at } } }
 *
 * Storage is whatever path the constructor receives (default: pin-cache.json
 * next to the project root). File is chmod 600 on save when possible — these
 * are sensitive secrets.
 */
class PinCache {
  constructor(filePath) {
    this.filePath = filePath || path.join(process.cwd(), 'pin-cache.json');
    this.byId = {};
    this._load();
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.byId && typeof parsed.byId === 'object') {
        this.byId = parsed.byId;
      }
    } catch (e) {
      console.warn(`[pin-cache] failed to load ${this.filePath}: ${e.message}`);
    }
  }

  _save() {
    try {
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ byId: this.byId }, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(tmp, this.filePath);
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        // best-effort
      }
    } catch (e) {
      console.warn(`[pin-cache] failed to save ${this.filePath}: ${e.message}`);
    }
  }

  set(id, { password, name, device_id }) {
    if (!id || !password) return;
    this.byId[String(id)] = {
      password: String(password),
      name: name || '',
      device_id: device_id || null,
      created_at: Date.now(),
    };
    this._save();
  }

  get(id) {
    if (!id) return null;
    return this.byId[String(id)] || null;
  }

  delete(id) {
    if (!id) return;
    delete this.byId[String(id)];
    this._save();
  }

  /**
   * Merge cached `password` values into a list returned by Tuya, keyed by
   * password id. Does NOT prune entries — we don't know if Tuya filtered
   * them out (e.g. `valid=true` query parameter) or actually deleted them.
   */
  enrich(list) {
    return list.map((p) => {
      const id = p.password_id ?? p.id;
      const cached = this.get(id);
      return cached
        ? { ...p, password: cached.password, _cached_at: cached.created_at }
        : { ...p };
    });
  }
}

module.exports = { PinCache };
