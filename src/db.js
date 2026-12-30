'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { normalizeLockEventMs } = require('./lock-event-time');

/**
 * SQLite-backed store for the property management system.
 *
 * Schema (kept small on purpose — this app runs on a single host
 * managing a single operator's portfolio):
 *
 *   properties (id, name, address, notes, created_at)
 *   rooms      (id, property_id, number, name, notes, created_at)
 *   smartlocks (device_id PK = Tuya device id, name, room_id, notes,
 *               registered_at, last_status_at, last_battery, last_seen_ms)
 *               — last_seen_ms = waktu lock/unlock terakhir (dari Tuya
 *               shadow); kolom legacy last_online tetap ada di skema
 *               supaya migrasi DB lama tetap kompatibel, tapi tidak
 *               lagi di-update / di-baca.
 *   tenants    (id, full_name, …) — penyewa (sewa/admin atau booking lunas)
 *   customers  (id, email, password_hash, …) — akun marketplace /book
 *   rentals    (id, tenant_id, room_id, start_at, end_at, pin,
 *               pin_password_id, status, notes, created_at)
 *   access_logs (riwayat buka pintu kamar/gerbang oleh penyewa/admin)
 *
 * Foreign keys use ON DELETE behaviour appropriate to each relationship.
 */

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function openDb(dbPath) {
  ensureDir(path.dirname(dbPath));
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS properties (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      address    TEXT,
      notes      TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rooms (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id   INTEGER NOT NULL REFERENCES properties(id) ON DELETE CASCADE,
      number        TEXT NOT NULL,
      name          TEXT,
      notes         TEXT,
      price_daily   INTEGER,
      price_monthly INTEGER,
      price_yearly  INTEGER,
      bookable      INTEGER NOT NULL DEFAULT 1,
      created_at    INTEGER NOT NULL,
      UNIQUE(property_id, number)
    );
    CREATE INDEX IF NOT EXISTS rooms_property_idx ON rooms(property_id);

    CREATE TABLE IF NOT EXISTS smartlocks (
      device_id        TEXT PRIMARY KEY,
      platform         TEXT NOT NULL DEFAULT 'tuya',
      name             TEXT,
      tuya_name        TEXT,
      room_id          INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      notes            TEXT,
      registered_at    INTEGER NOT NULL,
      last_status_at   INTEGER,
      last_online      INTEGER,
      last_battery     INTEGER,
      last_seen_ms     INTEGER
    );
    CREATE INDEX IF NOT EXISTS smartlocks_room_idx ON smartlocks(room_id);

    CREATE TABLE IF NOT EXISTS tenants (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      full_name   TEXT NOT NULL,
      address     TEXT,
      nik         TEXT,
      phone       TEXT,
      email       TEXT,
      ktp_path    TEXT,
      selfie_path TEXT,
      notes       TEXT,
      created_at  INTEGER NOT NULL
    );

    -- Akun Luckey /book (bukan penyewa). Jadi penyewa saat booking lunas
    -- atau saat di-link ke tenants yang dibuat admin.
    CREATE TABLE IF NOT EXISTS customers (
      id                     INTEGER PRIMARY KEY AUTOINCREMENT,
      email                  TEXT NOT NULL,
      password_hash          TEXT NOT NULL,
      full_name              TEXT NOT NULL,
      phone                  TEXT,
      address                TEXT,
      nik                    TEXT,
      ktp_path               TEXT,
      selfie_path            TEXT,
      email_verified_at      INTEGER,
      email_verify_token     TEXT,
      email_verify_expires_at INTEGER,
      tenant_id              INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
      created_at             INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS customers_email_uq
      ON customers(email) WHERE email IS NOT NULL AND email != '';
    CREATE INDEX IF NOT EXISTS customers_verify_token_idx
      ON customers(email_verify_token);
    CREATE INDEX IF NOT EXISTS customers_tenant_idx ON customers(tenant_id);

    CREATE TABLE IF NOT EXISTS rentals (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
      room_id         INTEGER NOT NULL REFERENCES rooms(id) ON DELETE RESTRICT,
      start_at        INTEGER NOT NULL,
      end_at          INTEGER NOT NULL,
      pin             TEXT,
      pin_password_id TEXT,
      pin_device_id   TEXT,
      status          TEXT NOT NULL DEFAULT 'active',
      notes           TEXT,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rentals_tenant_idx ON rentals(tenant_id);
    CREATE INDEX IF NOT EXISTS rentals_room_idx   ON rentals(room_id);

    CREATE TABLE IF NOT EXISTS payments (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      rental_id   INTEGER NOT NULL REFERENCES rentals(id) ON DELETE CASCADE,
      amount      INTEGER NOT NULL,
      paid_at     INTEGER NOT NULL,
      method      TEXT,
      notes       TEXT,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payments_rental_idx ON payments(rental_id);

    -- Generic key/value store for app-level settings (currently used to
    -- hold platform credentials so operator can configure Tuya / TTLock
    -- from the UI without editing .env + restarting). Values are stored
    -- in plaintext; SQLite file should be chmod 600 (handled by deploy).
    CREATE TABLE IF NOT EXISTS app_settings (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      updated_at INTEGER NOT NULL
    );

    -- Per-lock data needed for TTLock BLE direct path (platform =
    -- 'ttlock-ble-mqtt'). Populated when operator pairs lock via the
    -- pairing CLI/wizard (factory reset + first init via ttlock-sdk-js).
    -- device_id (=smartlocks.device_id) here is the lock's BLE MAC,
    -- normalized lowercase no separators (e.g. "98533f1abcde"). The
    -- lock_data_json blob is what ttlock-sdk-js calls TTLockData --
    -- encryption keys, admin password, settings. Treat as a secret
    -- (rotation requires re-pairing the lock).
    CREATE TABLE IF NOT EXISTS ttlock_ble_locks (
      device_id      TEXT PRIMARY KEY REFERENCES smartlocks(device_id) ON DELETE CASCADE,
      lock_mac       TEXT NOT NULL,
      lock_alias     TEXT,
      lock_data_json TEXT NOT NULL,
      gateway_id     TEXT,
      paired_at      INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ttlock_ble_locks_mac_idx ON ttlock_ble_locks(lock_mac);
    CREATE INDEX IF NOT EXISTS ttlock_ble_locks_gw_idx  ON ttlock_ble_locks(gateway_id);

    -- Reader gerbang per properti: satu smartlock menerima PIN tambahan
    -- dari setiap kamar (disinkronkan terpisah dari lock kamar).
    CREATE TABLE IF NOT EXISTS property_gate_readers (
      property_id  INTEGER PRIMARY KEY REFERENCES properties(id) ON DELETE CASCADE,
      device_id    TEXT NOT NULL REFERENCES smartlocks(device_id) ON DELETE CASCADE,
      created_at   INTEGER NOT NULL,
      updated_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gate_readers_device_idx ON property_gate_readers(device_id);

    -- State sinkronisasi PIN sewa → reader gerbang (satu baris per rental).
    CREATE TABLE IF NOT EXISTS gate_pin_sync (
      rental_id        INTEGER PRIMARY KEY REFERENCES rentals(id) ON DELETE CASCADE,
      gate_device_id   TEXT NOT NULL REFERENCES smartlocks(device_id) ON DELETE CASCADE,
      pin              TEXT,
      pin_password_id  TEXT,
      synced_at        INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS gate_pin_sync_device_idx ON gate_pin_sync(gate_device_id);

    -- Pending Midtrans charges (QRIS). settlement creates a row in payments.
    CREATE TABLE IF NOT EXISTS payment_intents (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id        TEXT NOT NULL UNIQUE,
      rental_id       INTEGER NOT NULL REFERENCES rentals(id) ON DELETE CASCADE,
      period_index    INTEGER,
      period_label    TEXT,
      amount          INTEGER NOT NULL,
      transaction_id  TEXT,
      qr_url          TEXT,
      status          TEXT NOT NULL DEFAULT 'pending',
      payment_id      INTEGER REFERENCES payments(id) ON DELETE SET NULL,
      raw_response    TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS payment_intents_rental_idx ON payment_intents(rental_id);
    CREATE INDEX IF NOT EXISTS payment_intents_status_idx ON payment_intents(status);

    -- Riwayat pembukaan pintu (smartlock kamar & reader gerbang).
    -- Diisi dari remote unlock admin + sinkronisasi lock-record platform.
    CREATE TABLE IF NOT EXISTS access_logs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      occurred_at  INTEGER NOT NULL,
      device_id    TEXT NOT NULL,
      device_name  TEXT,
      platform     TEXT,
      target       TEXT NOT NULL DEFAULT 'unknown',
      method       TEXT NOT NULL DEFAULT 'unknown',
      actor_type   TEXT NOT NULL DEFAULT 'unknown',
      success      INTEGER NOT NULL DEFAULT 1,
      property_id  INTEGER REFERENCES properties(id) ON DELETE SET NULL,
      room_id      INTEGER REFERENCES rooms(id) ON DELETE SET NULL,
      rental_id    INTEGER REFERENCES rentals(id) ON DELETE SET NULL,
      tenant_id    INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
      source       TEXT,
      source_uid   TEXT UNIQUE,
      notes        TEXT,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS access_logs_occurred_idx ON access_logs(occurred_at DESC);
    CREATE INDEX IF NOT EXISTS access_logs_device_idx ON access_logs(device_id);
    CREATE INDEX IF NOT EXISTS access_logs_tenant_idx ON access_logs(tenant_id);
    CREATE INDEX IF NOT EXISTS access_logs_property_idx ON access_logs(property_id);
    CREATE INDEX IF NOT EXISTS access_logs_target_idx ON access_logs(target);

    -- Luckey customer accounts (marketplace guest users).
    CREATE TABLE IF NOT EXISTS guests (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      email         TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name     TEXT NOT NULL,
      phone         TEXT,
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS guests_email_idx ON guests(email);

    -- Short-stay bookings (Luckey marketplace).
    -- customer_id = akun /book; tenant_id diisi saat lunas (jadi penyewa).
    CREATE TABLE IF NOT EXISTS bookings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id     INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
      customer_id     INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
      tenant_id       INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
      room_id         INTEGER REFERENCES rooms(id) ON DELETE RESTRICT,
      check_in_at     INTEGER NOT NULL,
      check_out_at    INTEGER NOT NULL,
      nights          INTEGER NOT NULL,
      amount          INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending_payment',
      qr_token        TEXT NOT NULL UNIQUE,
      pin             TEXT,
      pin_password_id TEXT,
      pin_device_id   TEXT,
      paid_at         INTEGER,
      checked_in_at   INTEGER,
      checked_out_at  INTEGER,
      notes           TEXT,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS bookings_property_idx ON bookings(property_id);
    CREATE INDEX IF NOT EXISTS bookings_customer_idx ON bookings(customer_id);
    CREATE INDEX IF NOT EXISTS bookings_tenant_idx ON bookings(tenant_id);
    CREATE INDEX IF NOT EXISTS bookings_room_idx ON bookings(room_id);
    CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status);
    CREATE INDEX IF NOT EXISTS bookings_qr_token_idx ON bookings(qr_token);

    -- Snapshot terakhir + jejak lengkap yang bridge kirim ke server
    -- (setiap health ~60s dan setiap pergantian online/offline).
    CREATE TABLE IF NOT EXISTS bridge_gateway_state (
      gateway_id   TEXT PRIMARY KEY,
      status       TEXT,
      status_at    INTEGER,
      status_json  TEXT,
      health_json  TEXT,
      health_at    INTEGER,
      alias        TEXT,
      updated_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bridge_events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      gateway_id   TEXT NOT NULL,
      received_at  INTEGER NOT NULL,
      state        TEXT NOT NULL,
      reason       TEXT,
      payload_json TEXT,
      health_json  TEXT,
      health_at    INTEGER
    );
    CREATE INDEX IF NOT EXISTS bridge_events_gw_idx
      ON bridge_events(gateway_id, id DESC);

    CREATE TABLE IF NOT EXISTS booking_payment_intents (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id       TEXT NOT NULL UNIQUE,
      booking_id     INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
      amount         INTEGER NOT NULL,
      transaction_id TEXT,
      qr_url         TEXT,
      status         TEXT NOT NULL DEFAULT 'pending',
      raw_response   TEXT,
      created_at     INTEGER NOT NULL,
      updated_at     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS booking_payment_intents_booking_idx
      ON booking_payment_intents(booking_id);
    CREATE INDEX IF NOT EXISTS booking_payment_intents_status_idx
      ON booking_payment_intents(status);

    -- Multi-tenant operators (NOT the same as "tenants"/penyewa).
    CREATE TABLE IF NOT EXISTS operators (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      name       TEXT NOT NULL,
      slug       TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS operators_slug_idx ON operators(slug);

    CREATE TABLE IF NOT EXISTS operator_users (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      operator_id   INTEGER NOT NULL REFERENCES operators(id) ON DELETE CASCADE,
      username      TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name     TEXT,
      role          TEXT NOT NULL DEFAULT 'operator',
      created_at    INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS operator_users_operator_idx ON operator_users(operator_id);
  `);

  // ---- Light-weight migrations for existing DBs ----
  // SQLite has no "ADD COLUMN IF NOT EXISTS"; we probe the column list and
  // add what's missing. Safe & idempotent — runs once per boot.
  migrateAddColumn(db, 'rooms', 'price_daily',   'INTEGER');
  migrateAddColumn(db, 'rooms', 'price_monthly', 'INTEGER');
  migrateAddColumn(db, 'rooms', 'price_yearly',  'INTEGER');
  migrateAddColumn(db, 'rooms', 'room_type', 'TEXT');
  migrateAddColumn(db, 'rooms', 'discount_percent', 'INTEGER');
  migrateAddColumn(db, 'rooms', 'bookable', 'INTEGER NOT NULL DEFAULT 1');
  migrateAddColumn(db, 'bookings', 'room_type', 'TEXT');
  migrateAddColumn(db, 'smartlocks', 'tuya_name', 'TEXT');
  // Multi-platform support: legacy rows default to 'tuya' so existing
  // installs keep working without manual intervention. Index is created
  // AFTER the migration so existing DBs (which don't have the column
  // yet at schema-init time) don't fail on first boot.
  migrateAddColumn(db, 'smartlocks', 'platform',  "TEXT NOT NULL DEFAULT 'tuya'");
  migrateAddColumn(db, 'tenants', 'email', 'TEXT');
  migrateAddColumn(db, 'rentals', 'billing_scheme', 'TEXT');
  migrateAddColumn(db, 'rentals', 'billing_extra_periods', 'INTEGER NOT NULL DEFAULT 0');
  migrateAddColumn(db, 'gate_pin_sync', 'known_pins', 'TEXT');
  migrateAddColumn(db, 'properties', 'slug', 'TEXT');
  migrateAddColumn(db, 'properties', 'operator_id', 'INTEGER REFERENCES operators(id)');
  migrateAddColumn(db, 'tenants', 'operator_id', 'INTEGER REFERENCES operators(id)');
  migrateAddColumn(db, 'smartlocks', 'operator_id', 'INTEGER REFERENCES operators(id)');
  migrateAddColumn(db, 'guests', 'email_verified_at', 'INTEGER');
  migrateAddColumn(db, 'guests', 'email_verify_token', 'TEXT');
  migrateAddColumn(db, 'guests', 'email_verify_expires_at', 'INTEGER');
  migrateAddColumn(db, 'guests', 'address', 'TEXT');
  migrateAddColumn(db, 'guests', 'nik', 'TEXT');
  // Marketplace Luckey: penyewa = akun customer (tidak ada entitas guest terpisah).
  migrateAddColumn(db, 'tenants', 'password_hash', 'TEXT');
  migrateAddColumn(db, 'tenants', 'email_verified_at', 'INTEGER');
  migrateAddColumn(db, 'tenants', 'email_verify_token', 'TEXT');
  migrateAddColumn(db, 'tenants', 'email_verify_expires_at', 'INTEGER');
  migrateAddColumn(db, 'bookings', 'tenant_id', 'INTEGER REFERENCES tenants(id)');
  migrateAddColumn(db, 'bookings', 'payment_proof_path', 'TEXT');
  migrateAddColumn(db, 'bookings', 'payment_proof_at', 'INTEGER');
  migrateAddColumn(db, 'bookings', 'payment_proof_note', 'TEXT');
  migrateAddColumn(db, 'bookings', 'qr_email_sent_at', 'INTEGER');
  migrateAddColumn(db, 'bookings', 'cancelled_by', 'TEXT');
  migrateAddColumn(db, 'bookings', 'cancelled_at', 'INTEGER');
  migrateAddColumn(db, 'operator_users', 'nav_json', 'TEXT');
  // Booking dibatalkan sebelum fitur cancelled_by = dari customer (satu-satunya path lama).
  db.exec(
    `UPDATE bookings
        SET cancelled_by = 'customer',
            cancelled_at = COALESCE(cancelled_at, created_at)
      WHERE status = 'cancelled'
        AND (cancelled_by IS NULL OR cancelled_by = '')`
  );
  db.exec('CREATE INDEX IF NOT EXISTS smartlocks_platform_idx ON smartlocks(platform);');
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS properties_slug_uq ON properties(slug) WHERE slug IS NOT NULL'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS properties_operator_idx ON properties(operator_id)'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS tenants_operator_idx ON tenants(operator_id)'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS smartlocks_operator_idx ON smartlocks(operator_id)'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS guests_verify_token_idx ON guests(email_verify_token)'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS tenants_verify_token_idx ON tenants(email_verify_token)'
  );
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS tenants_email_uq
       ON tenants(email) WHERE email IS NOT NULL AND email != ''`
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS bookings_tenant_idx ON bookings(tenant_id)'
  );
  // Akun yang sudah ada sebelum fitur verifikasi dianggap verified.
  db.exec(
    `UPDATE guests
        SET email_verified_at = COALESCE(email_verified_at, created_at)
      WHERE email_verified_at IS NULL
        AND email_verify_token IS NULL`
  );
  // Backfill riwayat PIN gerbang untuk rental yang sudah punya sync row.
  db.exec(
    `UPDATE gate_pin_sync
        SET known_pins = json_array(pin)
      WHERE known_pins IS NULL AND pin IS NOT NULL`
  );

  migrateGuestsIntoTenants(db);
  migrateBookingsToTenantOnly(db);
  migrateCustomersFromTenantAuth(db);

  return db;
}

/**
 * One-time: fold marketplace guests into tenants, then point bookings.tenant_id.
 * Safe to re-run — skips guests already represented by a tenant with same email
 * / already-linked bookings.
 */
function migrateGuestsIntoTenants(db) {
  let guests;
  try {
    guests = db.prepare('SELECT * FROM guests').all();
  } catch {
    return;
  }
  if (!guests.length) return;

  const findTenantByEmail = db.prepare(
    `SELECT * FROM tenants WHERE lower(trim(email)) = lower(trim(?)) LIMIT 1`
  );
  const insertTenant = db.prepare(
    `INSERT INTO tenants
       (full_name, address, nik, phone, email, ktp_path, selfie_path, notes,
        operator_id, password_hash, email_verified_at, email_verify_token,
        email_verify_expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, ?)`
  );
  const updateTenantAuth = db.prepare(
    `UPDATE tenants SET
       password_hash = COALESCE(password_hash, ?),
       email_verified_at = COALESCE(email_verified_at, ?),
       email_verify_token = COALESCE(email_verify_token, ?),
       email_verify_expires_at = COALESCE(email_verify_expires_at, ?),
       phone = CASE WHEN phone IS NULL OR trim(phone) = '' THEN ? ELSE phone END,
       nik = CASE WHEN nik IS NULL OR trim(nik) = '' THEN ? ELSE nik END,
       address = CASE WHEN address IS NULL OR trim(address) = '' THEN ? ELSE address END,
       full_name = CASE WHEN full_name IS NULL OR trim(full_name) = '' THEN ? ELSE full_name END
     WHERE id = ?`
  );
  const cols = db.prepare('PRAGMA table_info(bookings)').all();
  const hasGuestCol = cols.some((c) => c.name === 'guest_id');
  const hasTenantCol = cols.some((c) => c.name === 'tenant_id');
  const linkBookings = hasGuestCol && hasTenantCol
    ? db.prepare(
        `UPDATE bookings SET tenant_id = ?
          WHERE guest_id = ? AND (tenant_id IS NULL OR tenant_id = 0)`
      )
    : null;

  const tx = db.transaction((rows) => {
    for (const g of rows) {
      const email = g.email ? String(g.email).trim().toLowerCase() : null;
      if (!email) continue;
      let tenant = findTenantByEmail.get(email);
      if (!tenant) {
        const info = insertTenant.run(
          g.full_name || email,
          g.address || null,
          g.nik || null,
          g.phone || null,
          email,
          g.password_hash || null,
          g.email_verified_at || g.created_at || Date.now(),
          g.email_verify_token || null,
          g.email_verify_expires_at || null,
          g.created_at || Date.now()
        );
        tenant = { id: info.lastInsertRowid };
      } else {
        updateTenantAuth.run(
          g.password_hash || null,
          g.email_verified_at || g.created_at || null,
          g.email_verify_token || null,
          g.email_verify_expires_at || null,
          g.phone || null,
          g.nik || null,
          g.address || null,
          g.full_name || null,
          tenant.id
        );
      }
      if (linkBookings) linkBookings.run(tenant.id, g.id);
    }
  });
  tx(guests);
}

/** Rebuild bookings around tenant_id (drop guests FK). Idempotent. */
function migrateBookingsToTenantOnly(db) {
  let cols;
  try {
    cols = db.prepare('PRAGMA table_info(bookings)').all();
  } catch {
    return;
  }
  if (!cols.length) return;
  const hasGuest = cols.some((c) => c.name === 'guest_id');
  const hasTenant = cols.some((c) => c.name === 'tenant_id');
  if (!hasTenant) return;
  if (!hasGuest) return; // already migrated

  const orphan = db
    .prepare(
      `SELECT COUNT(*) AS c FROM bookings
        WHERE tenant_id IS NULL OR tenant_id = 0`
    )
    .get().c;
  if (orphan > 0) {
    console.warn(
      `[luckey] migrateBookingsToTenantOnly: ${orphan} booking(s) tanpa tenant_id — dilewati rebuild`
    );
    return;
  }

  db.exec('PRAGMA foreign_keys=OFF');
  db.exec(`
    CREATE TABLE IF NOT EXISTS bookings__tenant (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      property_id     INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
      tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE RESTRICT,
      room_id         INTEGER REFERENCES rooms(id) ON DELETE RESTRICT,
      check_in_at     INTEGER NOT NULL,
      check_out_at    INTEGER NOT NULL,
      nights          INTEGER NOT NULL,
      amount          INTEGER NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending_payment',
      qr_token        TEXT NOT NULL UNIQUE,
      pin             TEXT,
      pin_password_id TEXT,
      pin_device_id   TEXT,
      paid_at         INTEGER,
      checked_in_at   INTEGER,
      checked_out_at  INTEGER,
      notes           TEXT,
      created_at      INTEGER NOT NULL
    );
  `);
  const already = db.prepare('SELECT COUNT(*) AS c FROM bookings__tenant').get().c;
  if (already === 0) {
    db.exec(`
      INSERT INTO bookings__tenant
        (id, property_id, tenant_id, room_id, check_in_at, check_out_at, nights,
         amount, status, qr_token, pin, pin_password_id, pin_device_id, paid_at,
         checked_in_at, checked_out_at, notes, created_at)
      SELECT id, property_id, tenant_id, room_id, check_in_at, check_out_at, nights,
             amount, status, qr_token, pin, pin_password_id, pin_device_id, paid_at,
             checked_in_at, checked_out_at, notes, created_at
        FROM bookings
       WHERE tenant_id IS NOT NULL;
    `);
  }
  db.exec('DROP TABLE bookings');
  db.exec('ALTER TABLE bookings__tenant RENAME TO bookings');
  db.exec('CREATE INDEX IF NOT EXISTS bookings_property_idx ON bookings(property_id)');
  db.exec('CREATE INDEX IF NOT EXISTS bookings_tenant_idx ON bookings(tenant_id)');
  db.exec('CREATE INDEX IF NOT EXISTS bookings_room_idx ON bookings(room_id)');
  db.exec('CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status)');
  db.exec('CREATE INDEX IF NOT EXISTS bookings_qr_token_idx ON bookings(qr_token)');
  db.exec('PRAGMA foreign_keys=ON');
}

/**
 * Split marketplace accounts out of tenants into customers.
 * - tenants with password_hash → customers
 * - keep tenant row only if sudah sewa/booking lunas (atau admin tanpa password)
 * - bookings.customer_id wajib; tenant_id nullable sampai lunas
 */
function migrateCustomersFromTenantAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      email                   TEXT NOT NULL,
      password_hash           TEXT NOT NULL,
      full_name               TEXT NOT NULL,
      phone                   TEXT,
      address                 TEXT,
      nik                     TEXT,
      ktp_path                TEXT,
      selfie_path             TEXT,
      email_verified_at       INTEGER,
      email_verify_token      TEXT,
      email_verify_expires_at INTEGER,
      tenant_id               INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
      created_at              INTEGER NOT NULL
    );
  `);
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS customers_email_uq
      ON customers(email) WHERE email IS NOT NULL AND email != ''
  `);
  db.exec(
    'CREATE INDEX IF NOT EXISTS customers_verify_token_idx ON customers(email_verify_token)'
  );
  db.exec(
    'CREATE INDEX IF NOT EXISTS customers_tenant_idx ON customers(tenant_id)'
  );

  let bookingCols;
  try {
    bookingCols = db.prepare('PRAGMA table_info(bookings)').all();
  } catch {
    return;
  }
  if (!bookingCols.length) return;

  const hasCustomerCol = bookingCols.some((c) => c.name === 'customer_id');
  const tenantAuthRows = db
    .prepare(
      `SELECT * FROM tenants
        WHERE password_hash IS NOT NULL AND trim(password_hash) != ''`
    )
    .all();

  const findCustomer = db.prepare(
    `SELECT id FROM customers WHERE lower(trim(email)) = lower(trim(?)) LIMIT 1`
  );
  const insertCustomer = db.prepare(
    `INSERT INTO customers
       (email, password_hash, full_name, phone, address, nik, ktp_path, selfie_path,
        email_verified_at, email_verify_token, email_verify_expires_at, tenant_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const tenantToCustomer = new Map();
  for (const t of tenantAuthRows) {
    const email = String(t.email || '').trim();
    if (!email) continue;
    let existing = findCustomer.get(email);
    if (!existing) {
      const hasRental = db
        .prepare('SELECT COUNT(*) AS c FROM rentals WHERE tenant_id = ?')
        .get(t.id).c;
      const hasPaidBooking = db
        .prepare(
          `SELECT COUNT(*) AS c FROM bookings
            WHERE tenant_id = ?
              AND status IN ('paid', 'checked_in', 'checked_out')`
        )
        .get(t.id).c;
      const keepTenant = hasRental > 0 || hasPaidBooking > 0;
      const info = insertCustomer.run(
        email.toLowerCase(),
        t.password_hash,
        t.full_name || email,
        t.phone || null,
        t.address || null,
        t.nik || null,
        t.ktp_path || null,
        t.selfie_path || null,
        t.email_verified_at || null,
        t.email_verify_token || null,
        t.email_verify_expires_at || null,
        keepTenant ? t.id : null,
        t.created_at || Date.now()
      );
      existing = { id: info.lastInsertRowid };
    }
    tenantToCustomer.set(Number(t.id), Number(existing.id));
  }

  if (!hasCustomerCol) {
    // Rebuild bookings: customer_id required, tenant_id nullable.
    const orphan = db
      .prepare(
        `SELECT COUNT(*) AS c FROM bookings b
          WHERE NOT EXISTS (
            SELECT 1 FROM customers c WHERE c.id = (
              SELECT id FROM customers WHERE 0
            )
          )
            AND b.tenant_id IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM customers cx
               WHERE cx.tenant_id = b.tenant_id
                  OR lower(trim(cx.email)) = lower(trim((
                       SELECT email FROM tenants WHERE id = b.tenant_id
                     )))
            )
            AND NOT EXISTS (
              SELECT 1 FROM tenants t
               WHERE t.id = b.tenant_id
                 AND t.password_hash IS NOT NULL
                 AND trim(t.password_hash) != ''
            )`
      )
      .get().c;

    // Ensure every booking tenant that lacks customer gets a placeholder customer
    // from tenant profile (admin penyewa with bookings only — rare).
    const bookingTenants = db
      .prepare('SELECT DISTINCT tenant_id FROM bookings WHERE tenant_id IS NOT NULL')
      .all();
    for (const { tenant_id } of bookingTenants) {
      if (tenantToCustomer.has(Number(tenant_id))) continue;
      const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenant_id);
      if (!t) continue;
      const email =
        (t.email && String(t.email).trim().toLowerCase()) ||
        `tenant-${t.id}@local.luckey`;
      let c = findCustomer.get(email);
      if (!c) {
        const info = insertCustomer.run(
          email,
          '!', // not loginable; placeholder for FK only
          t.full_name || email,
          t.phone || null,
          t.address || null,
          t.nik || null,
          t.ktp_path || null,
          t.selfie_path || null,
          Date.now(),
          null,
          null,
          t.id,
          t.created_at || Date.now()
        );
        c = { id: info.lastInsertRowid };
      }
      tenantToCustomer.set(Number(tenant_id), Number(c.id));
    }

    void orphan;

    db.exec('PRAGMA foreign_keys=OFF');
    db.exec(`
      CREATE TABLE IF NOT EXISTS bookings__cust (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id     INTEGER NOT NULL REFERENCES properties(id) ON DELETE RESTRICT,
        customer_id     INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
        tenant_id       INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
        room_id         INTEGER REFERENCES rooms(id) ON DELETE RESTRICT,
        check_in_at     INTEGER NOT NULL,
        check_out_at    INTEGER NOT NULL,
        nights          INTEGER NOT NULL,
        amount          INTEGER NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending_payment',
        qr_token        TEXT NOT NULL UNIQUE,
        pin             TEXT,
        pin_password_id TEXT,
        pin_device_id   TEXT,
        paid_at         INTEGER,
        checked_in_at   INTEGER,
        checked_out_at  INTEGER,
        notes           TEXT,
        created_at      INTEGER NOT NULL
      );
    `);
    const already = db.prepare('SELECT COUNT(*) AS c FROM bookings__cust').get().c;
    if (already === 0) {
      const rows = db.prepare('SELECT * FROM bookings').all();
      const ins = db.prepare(
        `INSERT INTO bookings__cust
           (id, property_id, customer_id, tenant_id, room_id, check_in_at, check_out_at,
            nights, amount, status, qr_token, pin, pin_password_id, pin_device_id,
            paid_at, checked_in_at, checked_out_at, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const b of rows) {
        const cid = tenantToCustomer.get(Number(b.tenant_id));
        if (!cid) {
          console.warn(
            `[luckey] migrateCustomers: skip booking #${b.id} tanpa customer map`
          );
          continue;
        }
        const keepTenant =
          b.status === 'paid' ||
          b.status === 'checked_in' ||
          b.status === 'checked_out';
        ins.run(
          b.id,
          b.property_id,
          cid,
          keepTenant ? b.tenant_id : null,
          b.room_id,
          b.check_in_at,
          b.check_out_at,
          b.nights,
          b.amount,
          b.status,
          b.qr_token,
          b.pin,
          b.pin_password_id,
          b.pin_device_id,
          b.paid_at,
          b.checked_in_at,
          b.checked_out_at,
          b.notes,
          b.created_at
        );
      }
    }
    db.exec('DROP TABLE bookings');
    db.exec('ALTER TABLE bookings__cust RENAME TO bookings');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_property_idx ON bookings(property_id)');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_customer_idx ON bookings(customer_id)');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_tenant_idx ON bookings(tenant_id)');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_room_idx ON bookings(room_id)');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_status_idx ON bookings(status)');
    db.exec('CREATE INDEX IF NOT EXISTS bookings_qr_token_idx ON bookings(qr_token)');
    db.exec('PRAGMA foreign_keys=ON');
  } else {
    // customer_id already present — backfill missing links only
    migrateAddColumn(db, 'bookings', 'customer_id', 'INTEGER REFERENCES customers(id)');
    const missing = db
      .prepare('SELECT * FROM bookings WHERE customer_id IS NULL')
      .all();
    for (const b of missing) {
      const cid = tenantToCustomer.get(Number(b.tenant_id));
      if (!cid) continue;
      db.prepare('UPDATE bookings SET customer_id = ? WHERE id = ?').run(cid, b.id);
    }
  }

  // Hapus tenant marketplace-only (punya password, tidak punya sewa/booking lunas).
  const demote = db
    .prepare(
      `SELECT t.id FROM tenants t
        WHERE t.password_hash IS NOT NULL AND trim(t.password_hash) != ''
          AND NOT EXISTS (SELECT 1 FROM rentals r WHERE r.tenant_id = t.id)
          AND NOT EXISTS (
            SELECT 1 FROM bookings b
             WHERE b.tenant_id = t.id
               AND b.status IN ('paid', 'checked_in', 'checked_out')
          )`
    )
    .all();
  const clearLink = db.prepare(
    'UPDATE customers SET tenant_id = NULL WHERE tenant_id = ?'
  );
  const delTenant = db.prepare('DELETE FROM tenants WHERE id = ?');
  for (const { id } of demote) {
    clearLink.run(id);
    // Clear booking tenant_id leftovers (pending/cancelled)
    db.prepare(
      'UPDATE bookings SET tenant_id = NULL WHERE tenant_id = ?'
    ).run(id);
    delTenant.run(id);
  }

  // Auth fields tidak lagi dipakai di tenants untuk login /book.
  db.prepare(
    `UPDATE tenants SET
       password_hash = NULL,
       email_verify_token = NULL,
       email_verify_expires_at = NULL
     WHERE password_hash IS NOT NULL`
  ).run();
}

function parseBridgeJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function presentBridgeSnapshot(row) {
  return {
    gateway_id: row.gateway_id,
    status: row.status || null,
    status_at: row.status_at || null,
    health: parseBridgeJson(row.health_json),
    health_at: row.health_at || null,
  };
}

function presentBridgeEvent(row) {
  return {
    id: row.id,
    gateway_id: row.gateway_id,
    received_at: row.received_at,
    state: row.state,
    reason: row.reason || null,
    payload: parseBridgeJson(row.payload_json),
    health: parseBridgeJson(row.health_json),
    health_at: row.health_at || null,
  };
}

const BRIDGE_EVENT_KEEP = 3000;

function migrateAddColumn(db, table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

class Store {
  constructor(dbPath) {
    this.db = openDb(dbPath);
    migrateAddColumn(this.db, 'bridge_events', 'payload_json', 'TEXT');
    migrateAddColumn(this.db, 'bridge_gateway_state', 'alias', 'TEXT');
  }

  // ---------- Simplo Bridge telemetry ----------

  upsertBridgeHealth(gatewayId, body) {
    const id = String(gatewayId || '').trim();
    if (!id) return;
    const now = Date.now();
    const json = JSON.stringify(body || {});
    this.db.prepare(
      `INSERT INTO bridge_gateway_state
         (gateway_id, health_json, health_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(gateway_id) DO UPDATE SET
         health_json = excluded.health_json,
         health_at = excluded.health_at,
         updated_at = excluded.updated_at`
    ).run(id, json, now, now);
    this._insertBridgeEvent({
      gatewayId: id,
      receivedAt: now,
      state: 'health',
      reason: null,
      payloadJson: json,
      healthJson: json,
      healthAt: now,
    });
  }

  /**
   * Catat pergantian online/offline. Payload health terakhir ikut
   * tersimpan di event offline supaya penyebab putus bisa dibaca
   * tanpa serial monitor.
   */
  recordBridgeStatus(gatewayId, body) {
    const id = String(gatewayId || '').trim();
    if (!id) return { changed: false };
    const now = Date.now();
    const state = String((body && body.state) || 'unknown');
    const reason = body && body.reason ? String(body.reason) : null;
    const prev = this.db
      .prepare(
        `SELECT status, health_json, health_at
         FROM bridge_gateway_state WHERE gateway_id = ?`
      )
      .get(id);
    this.db.prepare(
      `INSERT INTO bridge_gateway_state
         (gateway_id, status, status_at, status_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(gateway_id) DO UPDATE SET
         status = excluded.status,
         status_at = excluded.status_at,
         status_json = excluded.status_json,
         updated_at = excluded.updated_at`
    ).run(id, state, now, JSON.stringify(body || {}), now);
    if (prev && prev.status === state) return { changed: false };
    const offline = state === 'offline';
    this._insertBridgeEvent({
      gatewayId: id,
      receivedAt: now,
      state,
      reason,
      payloadJson: JSON.stringify(body || {}),
      healthJson: offline ? (prev && prev.health_json) || null : null,
      healthAt: offline ? (prev && prev.health_at) || null : null,
    });
    return { changed: true };
  }

  _insertBridgeEvent({
    gatewayId, receivedAt, state, reason, payloadJson, healthJson, healthAt,
  }) {
    this.db.prepare(
      `INSERT INTO bridge_events
         (gateway_id, received_at, state, reason, payload_json, health_json, health_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(
      gatewayId,
      receivedAt,
      state,
      reason,
      payloadJson,
      healthJson,
      healthAt
    );
    this.db.prepare(
      `DELETE FROM bridge_events
       WHERE gateway_id = ?
         AND id NOT IN (
           SELECT id FROM bridge_events
           WHERE gateway_id = ?
           ORDER BY id DESC
           LIMIT ?
         )`
    ).run(gatewayId, gatewayId, BRIDGE_EVENT_KEEP);
  }

  getBridgeSnapshot(gatewayId) {
    const row = this.db
      .prepare(`SELECT * FROM bridge_gateway_state WHERE gateway_id = ?`)
      .get(String(gatewayId || ''));
    return row ? presentBridgeSnapshot(row) : null;
  }

  /** gateway_id → alias tampilan. Kosong tidak ikut. */
  bridgeAliasMap() {
    const rows = this.db
      .prepare(
        `SELECT gateway_id, alias FROM bridge_gateway_state
         WHERE alias IS NOT NULL AND trim(alias) != ''`
      )
      .all();
    return new Map(rows.map((r) => [r.gateway_id, r.alias]));
  }

  /** Simpan nama tampilan. `null` / string kosong menghapus alias. */
  setBridgeAlias(gatewayId, alias) {
    const id = String(gatewayId || '').trim();
    const now = Date.now();
    const name = alias == null || String(alias).trim() === '' ? null : String(alias).trim();
    this.db
      .prepare(
        `INSERT INTO bridge_gateway_state (gateway_id, alias, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(gateway_id) DO UPDATE SET
           alias = excluded.alias,
           updated_at = excluded.updated_at`
      )
      .run(id, name, now);
    return name;
  }

  /** Hapus snapshot dan riwayat log satu gateway. Tidak menyentuh smartlock. */
  deleteBridge(gatewayId) {
    const id = String(gatewayId || '').trim();
    const tx = this.db.transaction(() => {
      const events = this.db
        .prepare('DELETE FROM bridge_events WHERE gateway_id = ?')
        .run(id);
      const state = this.db
        .prepare('DELETE FROM bridge_gateway_state WHERE gateway_id = ?')
        .run(id);
      return { events: events.changes, state: state.changes };
    });
    return tx();
  }

  /**
   * @param {string} gatewayId
   * @param {number|{ limit?: number, states?: string[]|string, sinceHours?: number, sinceMs?: number }} [opts]
   *   Backward-compatible: listBridgeEvents(id, 50) still works.
   */
  listBridgeEvents(gatewayId, opts = 50) {
    let limit = 100;
    let states = null;
    let sinceMs = null;
    if (opts != null && typeof opts === 'object' && !Array.isArray(opts)) {
      limit = opts.limit;
      if (Array.isArray(opts.states)) {
        states = opts.states.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
      } else if (typeof opts.states === 'string' && opts.states.trim()) {
        states = opts.states
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
      }
      if (opts.sinceMs != null && Number.isFinite(Number(opts.sinceMs))) {
        sinceMs = Number(opts.sinceMs);
      } else if (opts.sinceHours != null && Number.isFinite(Number(opts.sinceHours))) {
        const h = Number(opts.sinceHours);
        if (h > 0) sinceMs = Date.now() - h * 3600 * 1000;
      }
    } else if (opts != null) {
      limit = opts;
    }
    const n = Math.min(500, Math.max(1, Number(limit) || 100));
    const where = ['gateway_id = ?'];
    const params = [String(gatewayId || '')];
    if (states && states.length && !states.includes('all')) {
      where.push(`state IN (${states.map(() => '?').join(', ')})`);
      params.push(...states);
    }
    if (sinceMs != null && Number.isFinite(sinceMs)) {
      where.push('received_at >= ?');
      params.push(sinceMs);
    }
    params.push(n);
    return this.db
      .prepare(
        `SELECT * FROM bridge_events
         WHERE ${where.join(' AND ')}
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(...params)
      .map(presentBridgeEvent);
  }

  // ---------- properties ----------

  listProperties({ operatorId } = {}) {
    if (operatorId != null) {
      return this.db
        .prepare(
          `SELECT p.*,
                  (SELECT COUNT(*) FROM rooms r WHERE r.property_id = p.id) AS room_count
           FROM properties p
           WHERE p.operator_id = ?
           ORDER BY p.name COLLATE NOCASE`
        )
        .all(Number(operatorId));
    }
    return this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM rooms r WHERE r.property_id = p.id) AS room_count
         FROM properties p
         ORDER BY p.name COLLATE NOCASE`
      )
      .all();
  }

  getProperty(id) {
    return this.db.prepare('SELECT * FROM properties WHERE id = ?').get(id);
  }

  getPropertyBySlug(slug) {
    if (!slug) return null;
    return this.db
      .prepare('SELECT * FROM properties WHERE slug = ?')
      .get(String(slug).trim().toLowerCase());
  }

  createProperty({ name, address, notes, slug, operatorId }) {
    if (typeof name !== 'string' || !name.trim()) {
      throw Object.assign(new Error('Nama properti wajib diisi'), { status: 400 });
    }
    const slugNorm = normalizeSlug(slug);
    const info = this.db
      .prepare(
        `INSERT INTO properties (name, address, notes, slug, operator_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        name.trim(),
        address || null,
        notes || null,
        slugNorm,
        operatorId != null ? Number(operatorId) : null,
        Date.now()
      );
    return this.getProperty(info.lastInsertRowid);
  }

  updateProperty(id, { name, address, notes, slug, operatorId }) {
    const existing = this.getProperty(id);
    if (!existing) throw new Error('Properti tidak ditemukan');
    const nextSlug =
      slug !== undefined ? normalizeSlug(slug) : existing.slug || null;
    const nextOperator =
      operatorId !== undefined
        ? operatorId == null || operatorId === ''
          ? null
          : Number(operatorId)
        : existing.operator_id;
    this.db
      .prepare(
        `UPDATE properties
            SET name = ?, address = ?, notes = ?, slug = ?, operator_id = ?
          WHERE id = ?`
      )
      .run(
        name !== undefined ? String(name).trim() : existing.name,
        address !== undefined ? address : existing.address,
        notes !== undefined ? notes : existing.notes,
        nextSlug,
        nextOperator,
        id
      );
    return this.getProperty(id);
  }

  deleteProperty(id) {
    const out = this.db.prepare('DELETE FROM properties WHERE id = ?').run(id);
    return out.changes > 0;
  }

  // ---------- gate reader (reader gerbang per properti) ----------

  getPropertyGateReader(propertyId) {
    return this.db
      .prepare(
        `SELECT g.*,
                s.platform,
                COALESCE(s.tuya_name, s.name) AS device_name,
                s.room_id AS device_room_id
         FROM property_gate_readers g
         JOIN smartlocks s ON s.device_id = g.device_id
         WHERE g.property_id = ?`
      )
      .get(propertyId);
  }

  findGateReaderByDevice(deviceId) {
    return this.db
      .prepare(
        `SELECT g.*, p.name AS property_name
         FROM property_gate_readers g
         JOIN properties p ON p.id = g.property_id
         WHERE g.device_id = ?`
      )
      .get(deviceId);
  }

  setPropertyGateReader(propertyId, deviceId) {
    const prop = this.getProperty(propertyId);
    if (!prop) throw new Error('Properti tidak ditemukan');
    if (!deviceId) {
      this.clearPropertyGateReader(propertyId);
      return null;
    }
    const trimmed = String(deviceId).trim();
    const lock = this.getSmartlock(trimmed);
    if (!lock) throw new Error('Smartlock belum terdaftar');
    if (lock.room_id) {
      throw new Error(
        'Smartlock ini masih di-assign ke kamar. Lepas assign dulu di menu Smartlock.'
      );
    }
    const usedElsewhere = this.findGateReaderByDevice(trimmed);
    if (usedElsewhere && Number(usedElsewhere.property_id) !== Number(propertyId)) {
      throw new Error(
        `Smartlock ini sudah dipakai sebagai reader gerbang di properti "${usedElsewhere.property_name}".`
      );
    }
    const now = Date.now();
    const existing = this.getPropertyGateReader(propertyId);
    if (existing) {
      this.db
        .prepare(
          `UPDATE property_gate_readers
              SET device_id = ?, updated_at = ?
            WHERE property_id = ?`
        )
        .run(trimmed, now, propertyId);
    } else {
      this.db
        .prepare(
          `INSERT INTO property_gate_readers (property_id, device_id, created_at, updated_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(propertyId, trimmed, now, now);
    }
    return this.getPropertyGateReader(propertyId);
  }

  clearPropertyGateReader(propertyId) {
    const gate = this.getPropertyGateReader(propertyId);
    if (gate) {
      this.db
        .prepare('DELETE FROM gate_pin_sync WHERE gate_device_id = ?')
        .run(gate.device_id);
    }
    const out = this.db
      .prepare('DELETE FROM property_gate_readers WHERE property_id = ?')
      .run(propertyId);
    return out.changes > 0;
  }

  listGatePinSyncForProperty(propertyId) {
    return this.db
      .prepare(
        `SELECT gps.*,
                rt.status AS rental_status,
                rt.end_at   AS rental_end_at,
                r.number    AS room_number,
                t.full_name AS tenant_name
         FROM gate_pin_sync gps
         JOIN rentals rt ON rt.id = gps.rental_id
         JOIN rooms r ON r.id = rt.room_id
         JOIN tenants t ON t.id = rt.tenant_id
         WHERE r.property_id = ?
         ORDER BY r.number COLLATE NOCASE`
      )
      .all(propertyId);
  }

  getGatePinSync(rentalId) {
    return this.db
      .prepare('SELECT * FROM gate_pin_sync WHERE rental_id = ?')
      .get(rentalId);
  }

  listGatePinSyncForDevice(deviceId) {
    return this.db
      .prepare('SELECT * FROM gate_pin_sync WHERE gate_device_id = ?')
      .all(deviceId);
  }

  upsertGatePinSync({ rentalId, gateDeviceId, pin, pinPasswordId, extraKnownPins }) {
    const now = Date.now();
    const existing = this.getGatePinSync(rentalId);
    const known = new Set();
    if (existing?.known_pins) {
      try {
        const parsed = JSON.parse(existing.known_pins);
        if (Array.isArray(parsed)) {
          for (const p of parsed) known.add(String(p));
        }
      } catch (_) {}
    }
    if (existing?.pin) known.add(String(existing.pin));
    if (extraKnownPins) {
      for (const p of extraKnownPins) {
        if (p != null && String(p)) known.add(String(p));
      }
    }
    if (pin != null && String(pin)) known.add(String(pin));
    const knownJson = known.size ? JSON.stringify([...known]) : null;

    if (existing) {
      this.db
        .prepare(
          `UPDATE gate_pin_sync
              SET gate_device_id = ?, pin = ?, pin_password_id = ?,
                  synced_at = ?, known_pins = ?
            WHERE rental_id = ?`
        )
        .run(gateDeviceId, pin, pinPasswordId || null, now, knownJson, rentalId);
    } else {
      this.db
        .prepare(
          `INSERT INTO gate_pin_sync
             (rental_id, gate_device_id, pin, pin_password_id, synced_at, known_pins)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(rentalId, gateDeviceId, pin, pinPasswordId || null, now, knownJson);
    }
    return this.getGatePinSync(rentalId);
  }

  deleteGatePinSync(rentalId) {
    const out = this.db
      .prepare('DELETE FROM gate_pin_sync WHERE rental_id = ?')
      .run(rentalId);
    return out.changes > 0;
  }

  /** Hapus satu PIN dari state sync gerbang (baris sync atau entri known_pins). */
  purgeGatePinFromSyncState(deviceId, pin) {
    const target = String(pin);
    const rows = this.listGatePinSyncForDevice(deviceId);
    let changed = 0;
    for (const row of rows) {
      if (String(row.pin) === target) {
        if (this.deleteGatePinSync(row.rental_id)) changed += 1;
        continue;
      }
      let known = [];
      if (row.known_pins) {
        try {
          const parsed = JSON.parse(row.known_pins);
          if (Array.isArray(parsed)) known = parsed.map(String);
        } catch (_) {}
      }
      if (!known.includes(target)) continue;
      const next = known.filter((p) => p !== target);
      const knownJson = next.length ? JSON.stringify(next) : null;
      this.db
        .prepare('UPDATE gate_pin_sync SET known_pins = ?, synced_at = ? WHERE rental_id = ?')
        .run(knownJson, Date.now(), row.rental_id);
      changed += 1;
    }
    return changed;
  }

  listActiveRentalsWithPinForProperty(propertyId) {
    return this.db
      .prepare(
        `SELECT rt.*,
                t.full_name AS tenant_name,
                r.number    AS room_number,
                r.name      AS room_name,
                p.id        AS property_id,
                p.name      AS property_name,
                s.device_id AS lock_device_id,
                s.platform  AS lock_platform,
                COALESCE(s.tuya_name, s.name) AS lock_name
         FROM rentals rt
         JOIN tenants t ON t.id = rt.tenant_id
         JOIN rooms r ON r.id = rt.room_id
         JOIN properties p ON p.id = r.property_id
         LEFT JOIN smartlocks s ON s.room_id = r.id
         WHERE r.property_id = ?
           AND rt.status = 'active'
           AND rt.end_at >= strftime('%s','now')
           AND rt.pin IS NOT NULL
         ORDER BY r.number COLLATE NOCASE`
      )
      .all(propertyId);
  }

  // ---------- rooms ----------

  listRooms({ propertyId, operatorId } = {}) {
    const where = [];
    const params = [];
    if (propertyId) {
      where.push('r.property_id = ?');
      params.push(propertyId);
    }
    if (operatorId != null) {
      where.push('p.operator_id = ?');
      params.push(Number(operatorId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT r.*,
                p.name AS property_name,
                s.device_id AS lock_device_id,
                s.platform  AS lock_platform,
                COALESCE(s.tuya_name, s.name) AS lock_name,
                (SELECT id FROM rentals rt
                  WHERE rt.room_id = r.id
                    AND rt.status = 'active'
                    AND rt.end_at >= strftime('%s','now')
                  ORDER BY rt.end_at DESC LIMIT 1) AS active_rental_id
         FROM rooms r
         JOIN properties p ON p.id = r.property_id
         LEFT JOIN smartlocks s ON s.room_id = r.id
         ${whereSql}
         ORDER BY p.name COLLATE NOCASE, r.number COLLATE NOCASE`
      )
      .all(...params);
  }

  getRoom(id) {
    return this.db
      .prepare(
        `SELECT r.*, p.name AS property_name
         FROM rooms r
         JOIN properties p ON p.id = r.property_id
         WHERE r.id = ?`
      )
      .get(id);
  }

  createRoom({
    propertyId,
    number,
    name,
    notes,
    priceDaily,
    priceMonthly,
    priceYearly,
    discountPercent,
    roomType,
  }) {
    if (!propertyId) throw new Error('propertyId wajib diisi');
    if (!number || !String(number).trim()) {
      throw new Error('Nomor kamar wajib diisi');
    }
    const prop = this.getProperty(propertyId);
    if (!prop) throw new Error('Properti tidak ditemukan');
    const daily = normalizePrice(priceDaily);
    const discount = normalizeDiscountPercent(discountPercent);
    assertDiscountNeedsPrice(daily, discount);
    const info = this.db
      .prepare(
        `INSERT INTO rooms
           (property_id, number, name, notes,
            price_daily, price_monthly, price_yearly, discount_percent, room_type, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        propertyId,
        String(number).trim(),
        name || null,
        notes || null,
        daily,
        normalizePrice(priceMonthly),
        normalizePrice(priceYearly),
        discount,
        roomType ? String(roomType).trim() : null,
        Date.now()
      );
    return this.getRoom(info.lastInsertRowid);
  }

  updateRoom(id, patch) {
    const existing = this.getRoom(id);
    if (!existing) throw new Error('Kamar tidak ditemukan');
    const merged = {
      number:
        patch.number !== undefined
          ? String(patch.number).trim()
          : existing.number,
      name: patch.name !== undefined ? patch.name : existing.name,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      price_daily:
        patch.priceDaily !== undefined
          ? normalizePrice(patch.priceDaily)
          : existing.price_daily,
      price_monthly:
        patch.priceMonthly !== undefined
          ? normalizePrice(patch.priceMonthly)
          : existing.price_monthly,
      price_yearly:
        patch.priceYearly !== undefined
          ? normalizePrice(patch.priceYearly)
          : existing.price_yearly,
      discount_percent:
        patch.discountPercent !== undefined
          ? normalizeDiscountPercent(patch.discountPercent)
          : existing.discount_percent,
      room_type:
        patch.roomType !== undefined
          ? patch.roomType
            ? String(patch.roomType).trim()
            : null
          : existing.room_type,
      bookable:
        patch.bookable !== undefined
          ? normalizeBookableFlag(patch.bookable)
          : normalizeBookableFlag(existing.bookable),
    };
    assertDiscountNeedsPrice(merged.price_daily, merged.discount_percent);
    this.db
      .prepare(
        `UPDATE rooms
            SET number = ?, name = ?, notes = ?,
                price_daily = ?, price_monthly = ?, price_yearly = ?,
                discount_percent = ?, room_type = ?, bookable = ?
          WHERE id = ?`
      )
      .run(
        merged.number,
        merged.name,
        merged.notes,
        merged.price_daily,
        merged.price_monthly,
        merged.price_yearly,
        merged.discount_percent,
        merged.room_type,
        merged.bookable,
        id
      );
    return this.getRoom(id);
  }

  deleteRoom(id) {
    const out = this.db.prepare('DELETE FROM rooms WHERE id = ?').run(id);
    return out.changes > 0;
  }

  // ---------- smartlocks ----------

  listSmartlocks({ operatorId } = {}) {
    if (operatorId != null) {
      return this.db
        .prepare(
          `SELECT s.*,
                  r.id     AS room_id,
                  r.number AS room_number,
                  r.name   AS room_name,
                  p.id     AS property_id,
                  p.name   AS property_name,
                  tbl.gateway_id
           FROM smartlocks s
           LEFT JOIN rooms r      ON r.id = s.room_id
           LEFT JOIN properties p ON p.id = r.property_id
           LEFT JOIN ttlock_ble_locks tbl ON tbl.device_id = s.device_id
           WHERE p.operator_id = ? OR (s.room_id IS NULL AND s.operator_id = ?)
           ORDER BY s.name COLLATE NOCASE`
        )
        .all(Number(operatorId), Number(operatorId));
    }
    return this.db
      .prepare(
        `SELECT s.*,
                r.id     AS room_id,
                r.number AS room_number,
                r.name   AS room_name,
                p.id     AS property_id,
                p.name   AS property_name,
                tbl.gateway_id
         FROM smartlocks s
         LEFT JOIN rooms r      ON r.id = s.room_id
         LEFT JOIN properties p ON p.id = r.property_id
         LEFT JOIN ttlock_ble_locks tbl ON tbl.device_id = s.device_id
         ORDER BY s.name COLLATE NOCASE`
      )
      .all();
  }

  getSmartlock(deviceId) {
    return this.db
      .prepare(
        `SELECT s.*,
                r.number AS room_number,
                p.id     AS property_id,
                p.name   AS property_name,
                COALESCE(p.operator_id, s.operator_id) AS scope_operator_id
         FROM smartlocks s
         LEFT JOIN rooms r      ON r.id = s.room_id
         LEFT JOIN properties p ON p.id = r.property_id
         WHERE s.device_id = ?`
      )
      .get(deviceId);
  }

  registerSmartlock({ deviceId, platform, name, notes, operatorId }) {
    if (!deviceId || !String(deviceId).trim()) {
      throw Object.assign(new Error('device_id wajib diisi'), { status: 400 });
    }
    const trimmed = String(deviceId).trim();
    const plat = (platform || 'tuya').toLowerCase();
    if (!['tuya', 'ttlock', 'ttlock-ble-mqtt'].includes(plat)) {
      throw new Error(`Platform tidak didukung: ${plat}`);
    }
    const existing = this.getSmartlock(trimmed);
    if (existing) {
      if (existing.platform && existing.platform !== plat) {
        throw Object.assign(
          new Error(
            `device_id sudah terdaftar sebagai ${existing.platform}. ` +
              'Hapus smartlock lama dulu sebelum mendaftar ulang dengan platform lain.'
          ),
          { status: 409 }
        );
      }
      // Idempotent: refresh name/notes if provided. Platform change ditolak di atas.
      this.db
        .prepare(
          `UPDATE smartlocks
              SET name     = COALESCE(?, name),
                  notes    = COALESCE(?, notes),
                  operator_id = COALESCE(operator_id, ?)
            WHERE device_id = ?`
        )
        .run(
          name || null,
          notes || null,
          operatorId != null ? Number(operatorId) : null,
          trimmed
        );
      return this.getSmartlock(trimmed);
    }
    this.db
      .prepare(
        `INSERT INTO smartlocks (device_id, platform, name, notes, operator_id, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        trimmed,
        plat,
        name || null,
        notes || null,
        operatorId != null ? Number(operatorId) : null,
        Date.now()
      );
    return this.getSmartlock(trimmed);
  }

  updateSmartlock(deviceId, { name, notes }) {
    const existing = this.getSmartlock(deviceId);
    if (!existing) throw new Error('Smartlock tidak terdaftar');
    this.db
      .prepare('UPDATE smartlocks SET name = ?, notes = ? WHERE device_id = ?')
      .run(
        name !== undefined ? name : existing.name,
        notes !== undefined ? notes : existing.notes,
        deviceId
      );
    return this.getSmartlock(deviceId);
  }

  updateTtlockBleLockAlias(deviceId, lockAlias) {
    const existing = this.getTtlockBleLock(deviceId);
    if (!existing) throw new Error('Data pairing Simplo Bridge tidak ditemukan');
    const trimmed = String(lockAlias || '').trim();
    if (!trimmed) throw new Error('Alias lock tidak boleh kosong');
    this.db
      .prepare(
        `UPDATE ttlock_ble_locks
            SET lock_alias = ?, updated_at = ?
          WHERE device_id = ?`
      )
      .run(trimmed, Date.now(), deviceId);
    return this.getTtlockBleLock(deviceId);
  }

  assignSmartlock(deviceId, roomId) {
    const existing = this.getSmartlock(deviceId);
    if (!existing) throw new Error('Smartlock tidak terdaftar');
    if (roomId) {
      const room = this.getRoom(roomId);
      if (!room) throw new Error('Kamar tidak ditemukan');
      // A room can host only one lock (enforced by clearing siblings).
      this.db
        .prepare('UPDATE smartlocks SET room_id = NULL WHERE room_id = ?')
        .run(roomId);
      const prop = this.getProperty(room.property_id);
      this.db
        .prepare(
          'UPDATE smartlocks SET room_id = ?, operator_id = COALESCE(?, operator_id) WHERE device_id = ?'
        )
        .run(roomId, prop?.operator_id ?? null, deviceId);
      return this.getSmartlock(deviceId);
    }
    this.db
      .prepare('UPDATE smartlocks SET room_id = ? WHERE device_id = ?')
      .run(null, deviceId);
    return this.getSmartlock(deviceId);
  }

  updateSmartlockStatus(deviceId, { battery, lastSeenMs, deviceName, tuyaName }) {
    // `deviceName` is the device label from the upstream platform — Tuya
    // returns `info.name`, TTLock returns `lockAlias`. We cache it so the
    // smartlock list page renders without a live API call.
    //
    // The underlying column is still called `tuya_name` for historical
    // reasons (it predates TTLock support); we accept both `deviceName`
    // and the legacy `tuyaName` alias.
    //
    // NOTE: online/offline flag is intentionally not tracked anymore.
    // The only signal we trust is `last_seen_ms`, derived from the
    // timestamp of the most recent lock/unlock event upstream.
    const raw = deviceName !== undefined ? deviceName : tuyaName;
    const trimmedName =
      typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    const validLastSeen = normalizeLockEventMs(lastSeenMs);
    // `last_battery` pakai COALESCE seperti `tuya_name`: pemanggil yang cuma
    // menyetor `lastSeenMs` (rekam aktivitas lock, sync operation log) tidak
    // boleh menghapus pembacaan baterai terakhir yang masih valid.
    const sets = [
      'last_status_at = ?',
      'last_battery   = COALESCE(?, last_battery)',
      'tuya_name      = COALESCE(?, tuya_name)',
    ];
    const params = [
      Date.now(),
      Number.isFinite(battery) ? battery : null,
      trimmedName,
    ];
    if (validLastSeen !== undefined) {
      sets.splice(2, 0, 'last_seen_ms = ?');
      params.splice(2, 0, validLastSeen);
    }
    params.push(deviceId);
    this.db
      .prepare(`UPDATE smartlocks SET ${sets.join(', ')} WHERE device_id = ?`)
      .run(...params);
  }

  unregisterSmartlock(deviceId) {
    const out = this.db
      .prepare('DELETE FROM smartlocks WHERE device_id = ?')
      .run(deviceId);
    return out.changes > 0;
  }

  // ---------- ttlock BLE (per-lock pairing data) ----------
  //
  // Operator runs the pairing CLI/wizard once per lock — output is a
  // TTLockData JSON blob + MAC. We persist it here so the server can
  // re-create the SDK state on every restart without re-pairing.
  //
  // NOTE: `lock_data_json` contains AES keys & admin password. Treat
  // as secret. SQLite file should be chmod 600 (handled by deploy).

  upsertTtlockBleLock({
    deviceId,
    lockMac,
    lockAlias,
    lockDataJson,
    gatewayId,
  }) {
    if (!deviceId) throw new Error('device_id wajib diisi');
    if (!lockMac) throw new Error('lock_mac wajib diisi');
    if (!lockDataJson) throw new Error('lock_data_json wajib diisi');
    const normalizedMac = String(lockMac).toLowerCase().replace(/[^0-9a-f]/g, '');
    if (normalizedMac.length !== 12) {
      throw new Error(`lock_mac tidak valid (butuh 12 hex chars): ${lockMac}`);
    }
    const now = Date.now();
    const existing = this.getTtlockBleLock(deviceId);
    if (existing) {
      this.db
        .prepare(
          `UPDATE ttlock_ble_locks
              SET lock_mac       = ?,
                  lock_alias     = COALESCE(?, lock_alias),
                  lock_data_json = ?,
                  gateway_id     = COALESCE(?, gateway_id),
                  updated_at     = ?
            WHERE device_id = ?`
        )
        .run(
          normalizedMac,
          lockAlias || null,
          lockDataJson,
          gatewayId || null,
          now,
          deviceId
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO ttlock_ble_locks
             (device_id, lock_mac, lock_alias, lock_data_json, gateway_id, paired_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          deviceId,
          normalizedMac,
          lockAlias || null,
          lockDataJson,
          gatewayId || null,
          now,
          now
        );
    }
    return this.getTtlockBleLock(deviceId);
  }

  getTtlockBleLock(deviceId) {
    return this.db
      .prepare('SELECT * FROM ttlock_ble_locks WHERE device_id = ?')
      .get(deviceId);
  }

  listTtlockBleLocks() {
    return this.db
      .prepare('SELECT * FROM ttlock_ble_locks ORDER BY paired_at DESC')
      .all();
  }

  deleteTtlockBleLock(deviceId) {
    const out = this.db
      .prepare('DELETE FROM ttlock_ble_locks WHERE device_id = ?')
      .run(deviceId);
    return out.changes > 0;
  }

  // ---------- tenants ----------

  listTenants({ operatorId } = {}) {
    if (operatorId != null) {
      const oid = Number(operatorId);
      return this.db
        .prepare(
          `SELECT t.*,
                  (SELECT COUNT(*) FROM rentals r
                    JOIN rooms rm ON rm.id = r.room_id
                    JOIN properties p ON p.id = rm.property_id
                    WHERE r.tenant_id = t.id
                      AND p.operator_id = ?
                      AND r.status = 'active'
                      AND r.end_at >= strftime('%s','now')) AS active_rentals,
                  (SELECT r.id FROM rentals r
                    JOIN rooms rm ON rm.id = r.room_id
                    JOIN properties p ON p.id = rm.property_id
                    WHERE r.tenant_id = t.id
                      AND p.operator_id = ?
                      AND r.status = 'active'
                      AND r.end_at >= strftime('%s','now')
                    ORDER BY r.end_at DESC LIMIT 1) AS active_rental_id,
                  (SELECT p.name || ' · Kamar ' || rm.number
                     FROM rentals r
                     JOIN rooms rm ON rm.id = r.room_id
                     JOIN properties p ON p.id = rm.property_id
                    WHERE r.tenant_id = t.id
                      AND p.operator_id = ?
                      AND r.status = 'active'
                      AND r.end_at >= strftime('%s','now')
                    ORDER BY r.end_at DESC LIMIT 1) AS active_room_label
           FROM tenants t
           WHERE t.operator_id = ?
              OR EXISTS (
             SELECT 1 FROM rentals r
             JOIN rooms rm ON rm.id = r.room_id
             JOIN properties p ON p.id = rm.property_id
             WHERE r.tenant_id = t.id AND p.operator_id = ?
           )
              OR EXISTS (
             SELECT 1 FROM bookings b
             JOIN properties p ON p.id = b.property_id
             WHERE b.tenant_id = t.id
               AND p.operator_id = ?
               AND b.status IN ('paid', 'checked_in', 'checked_out')
           )
           ORDER BY t.full_name COLLATE NOCASE`
        )
        .all(oid, oid, oid, oid, oid, oid);
    }
    return this.db
      .prepare(
        `SELECT t.*,
                (SELECT COUNT(*) FROM rentals r
                  WHERE r.tenant_id = t.id
                    AND r.status = 'active'
                    AND r.end_at >= strftime('%s','now')) AS active_rentals,
                (SELECT r.id FROM rentals r
                  WHERE r.tenant_id = t.id
                    AND r.status = 'active'
                    AND r.end_at >= strftime('%s','now')
                  ORDER BY r.end_at DESC LIMIT 1) AS active_rental_id,
                (SELECT p.name || ' · Kamar ' || rm.number
                   FROM rentals r
                   JOIN rooms rm ON rm.id = r.room_id
                   JOIN properties p ON p.id = rm.property_id
                  WHERE r.tenant_id = t.id
                    AND r.status = 'active'
                    AND r.end_at >= strftime('%s','now')
                  ORDER BY r.end_at DESC LIMIT 1) AS active_room_label
         FROM tenants t
         ORDER BY t.full_name COLLATE NOCASE`
      )
      .all();
  }

  getActiveRentalForTenant(tenantId) {
    const row = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE tenant_id = ?
            AND status = 'active'
            AND end_at >= strftime('%s','now')
          ORDER BY end_at DESC LIMIT 1`
      )
      .get(tenantId);
    if (!row) return null;
    return this.getRental(row.id);
  }

  getTenant(id) {
    return this.db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
  }

  createTenant({
    fullName,
    address,
    nik,
    phone,
    email,
    ktpPath,
    selfiePath,
    notes,
    operatorId,
    passwordHash,
    emailVerifiedAt,
  }) {
    if (typeof fullName !== 'string' || !fullName.trim()) {
      throw Object.assign(new Error('Nama lengkap wajib diisi'), { status: 400 });
    }
    const emailNorm = normalizeEmail(email);
    if (passwordHash && !emailNorm) {
      throw new Error('Email wajib diisi untuk akun Luckey');
    }
    if (emailNorm && this.getTenantByEmail(emailNorm)) {
      const err = new Error('Email sudah terdaftar');
      err.status = 409;
      throw err;
    }
    const info = this.db
      .prepare(
        `INSERT INTO tenants
           (full_name, address, nik, phone, email, ktp_path, selfie_path, notes,
            operator_id, password_hash, email_verified_at, email_verify_token,
            email_verify_expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`
      )
      .run(
        fullName.trim(),
        address || null,
        nik || null,
        phone || null,
        emailNorm,
        ktpPath || null,
        selfiePath || null,
        notes || null,
        operatorId != null ? Number(operatorId) : null,
        passwordHash ? String(passwordHash) : null,
        emailVerifiedAt != null ? Number(emailVerifiedAt) : null,
        Date.now()
      );
    return this.getTenant(info.lastInsertRowid);
  }

  getTenantByEmail(email) {
    const e = normalizeEmail(email);
    if (!e) return null;
    return this.db
      .prepare('SELECT * FROM tenants WHERE lower(trim(email)) = ?')
      .get(e);
  }

  isTenantEmailVerified(tenant) {
    return Boolean(tenant && tenant.email_verified_at);
  }

  setTenantEmailVerification(tenantId, { token, expiresAt }) {
    this.db
      .prepare(
        `UPDATE tenants
            SET email_verify_token = ?,
                email_verify_expires_at = ?,
                email_verified_at = NULL
          WHERE id = ?`
      )
      .run(String(token), Number(expiresAt), Number(tenantId));
    return this.getTenant(tenantId);
  }

  getTenantByVerifyToken(token) {
    if (!token) return null;
    return this.db
      .prepare('SELECT * FROM tenants WHERE email_verify_token = ?')
      .get(String(token));
  }

  markTenantEmailVerified(tenantId) {
    this.db
      .prepare(
        `UPDATE tenants
            SET email_verified_at = ?,
                email_verify_token = NULL,
                email_verify_expires_at = NULL
          WHERE id = ?`
      )
      .run(Date.now(), Number(tenantId));
    return this.getTenant(tenantId);
  }

  updateTenant(id, patch) {
    const existing = this.getTenant(id);
    if (!existing) throw new Error('Penyewa tidak ditemukan');
    const merged = {
      full_name:
        patch.fullName !== undefined
          ? String(patch.fullName).trim()
          : existing.full_name,
      address: patch.address !== undefined ? patch.address : existing.address,
      nik: patch.nik !== undefined ? patch.nik : existing.nik,
      phone: patch.phone !== undefined ? patch.phone : existing.phone,
      email:
        patch.email !== undefined
          ? normalizeEmail(patch.email)
          : existing.email,
      ktp_path:
        patch.ktpPath !== undefined ? patch.ktpPath : existing.ktp_path,
      selfie_path:
        patch.selfiePath !== undefined
          ? patch.selfiePath
          : existing.selfie_path,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      password_hash:
        patch.passwordHash !== undefined
          ? patch.passwordHash
          : existing.password_hash,
    };
    if (!merged.full_name) throw new Error('Nama lengkap wajib diisi');
    if (
      merged.email &&
      merged.email !== existing.email &&
      this.getTenantByEmail(merged.email) &&
      this.getTenantByEmail(merged.email).id !== Number(id)
    ) {
      const err = new Error('Email sudah terdaftar');
      err.status = 409;
      throw err;
    }
    this.db
      .prepare(
        `UPDATE tenants
            SET full_name = ?, address = ?, nik = ?, phone = ?, email = ?,
                ktp_path = ?, selfie_path = ?, notes = ?, password_hash = ?
          WHERE id = ?`
      )
      .run(
        merged.full_name,
        merged.address,
        merged.nik,
        merged.phone,
        merged.email,
        merged.ktp_path,
        merged.selfie_path,
        merged.notes,
        merged.password_hash,
        id
      );
    return this.getTenant(id);
  }

  deleteTenant(id) {
    const tenant = this.getTenant(id);
    if (!tenant) return false;

    // Soft-vacate menyisakan baris cancelled/expired di rentals (riwayat pembayaran).
    // Hapus penyewa hanya ditolak kalau masih ada sewa AKTIF.
    this.expirePastDueRentals();
    const active = this.db
      .prepare(
        `SELECT id, room_id FROM rentals
          WHERE tenant_id = ? AND status = 'active'
          LIMIT 1`
      )
      .get(id);
    if (active) {
      throw Object.assign(
        new Error(
          'Penyewa masih punya sewa aktif. Kosongkan sewa di Manajemen Sewa dulu.'
        ),
        { status: 400, code: 'tenant_has_active_rental' }
      );
    }

    const openBooking = this.db
      .prepare(
        `SELECT id, status, room_id FROM bookings
          WHERE tenant_id = ?
            AND status IN (
              'pending_payment', 'awaiting_confirmation', 'paid', 'checked_in'
            )`
      )
      .all(id);

    // Kalau sewa sudah kosong, booking checked_in/paid yang tersisa biasanya
    // sisa orphan — auto check-out supaya hapus penyewa tidak macet.
    // Booking belum lunas tetap harus dibatalkan manual / via cancel.
    for (const b of openBooking) {
      if (b.status === 'checked_in' || b.status === 'paid') {
        this.updateBooking(b.id, {
          status: 'checked_out',
          checkedOutAt: Date.now(),
          pin: null,
          pinPasswordId: null,
          pinDeviceId: null,
        });
      } else {
        throw Object.assign(
          new Error(
            `Penyewa masih punya booking #${b.id} (${b.status}). ` +
              'Batalkan dulu di menu Booking.'
          ),
          { status: 400, code: 'tenant_has_open_booking' }
        );
      }
    }

    // Bersihkan sewa non-aktif (cancelled/expired) + payment cascade, supaya
    // FK rentals.tenant_id ON DELETE RESTRICT tidak mengunci hapus penyewa.
    const staleRentals = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE tenant_id = ? AND status != 'active'`
      )
      .all(id);
    const delRental = this.db.prepare('DELETE FROM rentals WHERE id = ?');
    const tx = this.db.transaction((rows) => {
      for (const row of rows) delRental.run(row.id);
      this.db
        .prepare('UPDATE customers SET tenant_id = NULL WHERE tenant_id = ?')
        .run(id);
      // Booking selesai (checked_out/cancelled) → tenant_id di-null via FK SET NULL
      // saat hapus tenant, tapi null-kan dulu supaya jelas di UI.
      this.db
        .prepare('UPDATE bookings SET tenant_id = NULL WHERE tenant_id = ?')
        .run(id);
      this.db.prepare('DELETE FROM tenants WHERE id = ?').run(id);
    });
    tx(staleRentals);
    return true;
  }

  // ---------- rentals ----------

  /**
   * Sewa yang status-nya masih 'active' tapi end_at sudah lewat harus
   * ditutup otomatis → 'expired'. Tanpa ini kamar terlihat punya dua sewa
   * aktif (periode lama + perpanjangan), dan PIN lama tetap menempel di DB.
   * Mengembalikan id sewa yang baru ditutup.
   */
  expirePastDueRentals() {
    const now = Math.floor(Date.now() / 1000);
    const overdue = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE status = 'active'
            AND end_at < ?`
      )
      .all(now);
    if (!overdue.length) return [];

    const mark = this.db.prepare(
      `UPDATE rentals
          SET status = 'expired',
              pin = NULL,
              pin_password_id = NULL,
              pin_device_id = NULL
        WHERE id = ?`
    );
    const clearGate = this.db.prepare(
      'DELETE FROM gate_pin_sync WHERE rental_id = ?'
    );
    const ids = [];
    const tx = this.db.transaction((rows) => {
      for (const row of rows) {
        const before = this.getRental(row.id);
        mark.run(row.id);
        try {
          clearGate.run(row.id);
        } catch (_) {
          /* tabel belum ada di DB lama */
        }
        if (before) {
          try {
            this.releaseBookingsForVacatedRental(before);
          } catch (_) {
            /* jangan gagalkan expire karena booking */
          }
        }
        ids.push(row.id);
      }
    });
    tx(overdue);
    return ids;
  }

  listRentals({ status, roomId, tenantId, operatorId } = {}) {
    this.expirePastDueRentals();
    const where = [];
    const params = [];
    if (status) {
      where.push('rt.status = ?');
      params.push(status);
    }
    if (roomId) {
      where.push('rt.room_id = ?');
      params.push(roomId);
    }
    if (tenantId) {
      where.push('rt.tenant_id = ?');
      params.push(tenantId);
    }
    if (operatorId != null) {
      where.push('p.operator_id = ?');
      params.push(Number(operatorId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT rt.*,
                t.full_name AS tenant_name,
                t.phone     AS tenant_phone,
                t.email     AS tenant_email,
                r.number    AS room_number,
                r.name      AS room_name,
                r.price_daily   AS room_price_daily,
                r.price_monthly AS room_price_monthly,
                r.price_yearly  AS room_price_yearly,
                COALESCE(r.discount_percent, 0) AS room_discount_percent,
                p.id        AS property_id,
                p.name      AS property_name,
                s.device_id AS lock_device_id,
                s.platform  AS lock_platform,
                COALESCE(s.tuya_name, s.name) AS lock_name,
                COALESCE(
                  (SELECT SUM(amount) FROM payments WHERE rental_id = rt.id),
                  0
                ) AS total_paid
         FROM rentals rt
         JOIN tenants t    ON t.id = rt.tenant_id
         JOIN rooms r      ON r.id = rt.room_id
         JOIN properties p ON p.id = r.property_id
         LEFT JOIN smartlocks s ON s.room_id = r.id
         ${whereSql}
         ORDER BY rt.start_at DESC`
      )
      .all(...params);
  }

  getRental(id) {
    return this.db
      .prepare(
        `SELECT rt.*,
                t.full_name AS tenant_name,
                t.phone     AS tenant_phone,
                t.email     AS tenant_email,
                r.number    AS room_number,
                r.name      AS room_name,
                r.price_daily   AS room_price_daily,
                r.price_monthly AS room_price_monthly,
                r.price_yearly  AS room_price_yearly,
                COALESCE(r.discount_percent, 0) AS room_discount_percent,
                p.id        AS property_id,
                p.name      AS property_name,
                s.device_id AS lock_device_id,
                s.platform  AS lock_platform,
                COALESCE(s.tuya_name, s.name) AS lock_name,
                COALESCE(
                  (SELECT SUM(amount) FROM payments WHERE rental_id = rt.id),
                  0
                ) AS total_paid
         FROM rentals rt
         JOIN tenants t    ON t.id = rt.tenant_id
         JOIN rooms r      ON r.id = rt.room_id
         JOIN properties p ON p.id = r.property_id
         LEFT JOIN smartlocks s ON s.room_id = r.id
         WHERE rt.id = ?`
      )
      .get(id);
  }

  createRental({
    tenantId,
    roomId,
    startAt,
    endAt,
    notes,
    billingScheme,
    allowMultipleRooms = false,
    allowUnbookable = false,
  }) {
    if (!tenantId) throw new Error('Pilih penyewa');
    if (!roomId) throw new Error('Pilih kamar');
    if (!startAt || !endAt) throw new Error('Tanggal mulai & berakhir wajib');
    if (Number(endAt) <= Number(startAt)) {
      throw new Error('Tanggal berakhir harus setelah tanggal mulai');
    }
    if (!this.getTenant(tenantId)) throw new Error('Penyewa tidak ditemukan');
    const room = this.getRoom(roomId);
    if (!room) throw new Error('Kamar tidak ditemukan');
    if (!allowUnbookable && Number(room.bookable) === 0) {
      throw Object.assign(
        new Error(
          `Kamar ${room.number} sedang nonaktif (maintenance). Aktifkan dulu sebelum membuat sewa.`
        ),
        { status: 409, code: 'room_inactive' }
      );
    }

    // Tutup dulu sewa kadaluarsa supaya cek bentrok di bawah akurat,
    // dan perpanjangan penyewa yang sama tidak terblokir oleh sewa lama.
    this.expirePastDueRentals();

    const allowedSchemes = new Set(['daily', 'monthly', 'yearly']);
    const scheme =
      billingScheme && allowedSchemes.has(String(billingScheme))
        ? String(billingScheme)
        : 'monthly';

    const start = Math.floor(Number(startAt));
    const end = Math.floor(Number(endAt));

    if (!allowMultipleRooms) {
      const activeForTenant = this.db
        .prepare(
          `SELECT rt.id, r.number AS room_number, p.name AS property_name
           FROM rentals rt
           JOIN rooms r ON r.id = rt.room_id
           JOIN properties p ON p.id = r.property_id
           WHERE rt.tenant_id = ?
             AND rt.status = 'active'
           LIMIT 1`
        )
        .get(tenantId);
      if (activeForTenant) {
        throw new Error(
          `Penyewa ini masih menyewa ${activeForTenant.property_name} · Kamar ${activeForTenant.room_number}. ` +
            'Satu penyewa hanya bisa sewa 1 kamar. Kosongkan sewa lama dulu.'
        );
      }
    }

    // Satu kamar = satu sewa aktif. Juga tolak overlap periode (mis. booking
    // masa depan yang bentrok dengan sewa yang masih jalan).
    const roomConflict = this.db
      .prepare(
        `SELECT rt.id, t.full_name AS tenant_name, rt.start_at, rt.end_at
         FROM rentals rt
         JOIN tenants t ON t.id = rt.tenant_id
         WHERE rt.room_id = ?
           AND rt.status = 'active'
           AND rt.start_at < ?
           AND rt.end_at > ?
         LIMIT 1`
      )
      .get(roomId, end, start);
    if (roomConflict) {
      throw new Error(
        `Kamar ini masih disewa ${roomConflict.tenant_name} (sewa #${roomConflict.id}). ` +
          'Kosongkan kamar dulu atau pilih periode yang tidak bentrok.'
      );
    }

    const info = this.db
      .prepare(
        `INSERT INTO rentals
           (tenant_id, room_id, start_at, end_at, status, notes,
            billing_scheme, billing_extra_periods, created_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, 0, ?)`
      )
      .run(
        tenantId,
        roomId,
        start,
        end,
        notes || null,
        scheme,
        Date.now()
      );
    return this.getRental(info.lastInsertRowid);
  }

  updateRentalPin(id, { pin, passwordId, deviceId }) {
    this.db
      .prepare(
        `UPDATE rentals
            SET pin = ?, pin_password_id = ?, pin_device_id = ?
          WHERE id = ?`
      )
      .run(pin || null, passwordId || null, deviceId || null, id);
    return this.getRental(id);
  }

  updateRental(id, { startAt, endAt, notes, status, billingScheme, billingExtraPeriods }) {
    const existing = this.getRental(id);
    if (!existing) throw new Error('Sewa tidak ditemukan');

    const nextStatus = status !== undefined ? status : existing.status;
    const closing =
      (nextStatus === 'expired' || nextStatus === 'cancelled') &&
      existing.status === 'active';

    this.db
      .prepare(
        `UPDATE rentals
            SET start_at = ?, end_at = ?, notes = ?, status = ?,
                billing_scheme = ?, billing_extra_periods = ?,
                pin = CASE WHEN ? THEN NULL ELSE pin END,
                pin_password_id = CASE WHEN ? THEN NULL ELSE pin_password_id END,
                pin_device_id = CASE WHEN ? THEN NULL ELSE pin_device_id END
          WHERE id = ?`
      )
      .run(
        startAt !== undefined ? Math.floor(Number(startAt)) : existing.start_at,
        endAt !== undefined ? Math.floor(Number(endAt)) : existing.end_at,
        notes !== undefined ? notes : existing.notes,
        nextStatus,
        billingScheme !== undefined ? billingScheme : existing.billing_scheme,
        billingExtraPeriods !== undefined
          ? Math.max(0, Math.floor(Number(billingExtraPeriods)))
          : existing.billing_extra_periods,
        closing ? 1 : 0,
        closing ? 1 : 0,
        closing ? 1 : 0,
        id
      );

    if (closing) {
      try {
        this.db.prepare('DELETE FROM gate_pin_sync WHERE rental_id = ?').run(id);
      } catch (_) {}
    }
    return this.getRental(id);
  }

  addBillingExtraPeriod(id) {
    const existing = this.getRental(id);
    if (!existing) throw new Error('Sewa tidak ditemukan');
    const next = (Number(existing.billing_extra_periods) || 0) + 1;
    return this.updateRental(id, { billingExtraPeriods: next });
  }

  vacateRental(id) {
    const existing = this.getRental(id);
    if (!existing) throw new Error('Sewa tidak ditemukan');
    const now = Math.floor(Date.now() / 1000);
    const endAt = existing.end_at > now ? now : existing.end_at;
    this.db
      .prepare(
        `UPDATE rentals
            SET status = 'cancelled',
                end_at = ?,
                pin = NULL,
                pin_password_id = NULL,
                pin_device_id = NULL
          WHERE id = ?`
      )
      .run(endAt, id);
    try {
      this.db.prepare('DELETE FROM gate_pin_sync WHERE rental_id = ?').run(id);
    } catch (_) {
      /* ignore */
    }
    // Bebaskan kamar di reception: booking Luckey yang masih checked_in/paid
    // harus ditutup, kalau tidak listAvailableRooms tetap menahan nomor kamar.
    this.releaseBookingsForVacatedRental(existing);
    return this.getRental(id);
  }

  /**
   * Saat sewa dikosongkan / expired ≈ check-out Luckey:
   * tutup booking terhubung (notes / kamar yang sama), plus booking lain
   * milik penyewa yang sama HANYA jika check_out_at-nya sudah habis
   * (≤ end sewa). Tidak menyapu booking multi-kamar yang masih berjalan.
   */
  releaseBookingsForVacatedRental(rental) {
    if (!rental) return [];
    const released = [];
    const seen = new Set();
    const roomId =
      rental.room_id != null ? Number(rental.room_id) : null;
    const tenantId =
      rental.tenant_id != null ? Number(rental.tenant_id) : null;

    const markOut = (booking, { cancel = false } = {}) => {
      if (!booking || seen.has(booking.id)) return;
      const locking = [
        'pending_payment',
        'awaiting_confirmation',
        'paid',
        'checked_in',
      ].includes(booking.status);
      if (!locking) return;
      seen.add(booking.id);
      if (
        cancel ||
        booking.status === 'pending_payment' ||
        booking.status === 'awaiting_confirmation'
      ) {
        this.updateBooking(booking.id, {
          status: 'cancelled',
          cancelledBy: 'admin',
          cancelledAt: Date.now(),
          pin: null,
          pinPasswordId: null,
          pinDeviceId: null,
        });
      } else {
        this.updateBooking(booking.id, {
          status: 'checked_out',
          checkedOutAt: Date.now(),
          pin: null,
          pinPasswordId: null,
          pinDeviceId: null,
        });
      }
      released.push(booking.id);
    };

    const noteMatch = String(rental.notes || '').match(
      /Booking Luckey #(\d+)/i
    );
    if (noteMatch) {
      markOut(this.getBooking(Number(noteMatch[1])));
    }

    // 1) Booking yang masih mengunci nomor kamar sewa ini.
    if (roomId != null) {
      const lockingOnRoom = this.db
        .prepare(
          `SELECT * FROM bookings
            WHERE room_id = ?
              AND status IN (
                'pending_payment', 'awaiting_confirmation', 'paid', 'checked_in'
              )`
        )
        .all(roomId);

      for (const b of lockingOnRoom) {
        const sameTenant =
          tenantId != null &&
          b.tenant_id != null &&
          Number(b.tenant_id) === tenantId;
        const unpaid =
          b.status === 'pending_payment' ||
          b.status === 'awaiting_confirmation';
        // Pending milik orang lain di kamar yang sama → jangan batalkan.
        if (unpaid && !sameTenant) continue;
        markOut(b, { cancel: unpaid && sameTenant });
      }
    }

    // 2) Booking lain milik penyewa yang sama — HANYA yang masa inapnya
    //    sudah habis (check_out_at <= akhir sewa yang baru ditutup).
    //
    // Sebelumnya semua paid/checked_in tenant ikut di-checkout (kasus Adam).
    // Itu salah untuk multi-booking: expire sewa #191/#192 (15 Nov) ikut
    // menutup #178–#181 yang seharusnya sampai 16 Nov.
    if (tenantId != null) {
      const rentalEndSec = Number(rental.end_at);
      const rentalEndMs = Number.isFinite(rentalEndSec)
        ? rentalEndSec * 1000
        : Date.now();
      const byTenant = this.db
        .prepare(
          `SELECT * FROM bookings
            WHERE tenant_id = ?
              AND status IN ('paid', 'checked_in')
              AND check_out_at IS NOT NULL
              AND check_out_at <= ?`
        )
        .all(tenantId, rentalEndMs);
      for (const b of byTenant) markOut(b);
    }

    return released;
  }

  deleteRental(id) {
    const existing = this.getRental(id);
    if (existing) this.releaseBookingsForVacatedRental(existing);
    const out = this.db.prepare('DELETE FROM rentals WHERE id = ?').run(id);
    return out.changes > 0;
  }

  // ---------- payments ----------

  listPayments({ rentalId } = {}) {
    const where = rentalId ? 'WHERE rental_id = ?' : '';
    const params = rentalId ? [rentalId] : [];
    return this.db
      .prepare(
        `SELECT * FROM payments ${where} ORDER BY paid_at DESC, id DESC`
      )
      .all(...params);
  }

  /**
   * Detailed payment list across all rentals, joined with tenant /
   * property / room context. Used by the Revenue (Pendapatan) page.
   * Optional from/to bounds are inclusive in unix-seconds.
   */
  listPaymentsDetailed({ from, to, operatorId } = {}) {
    const where = [];
    const params = [];
    if (from != null && Number.isFinite(Number(from))) {
      where.push('pm.paid_at >= ?');
      params.push(Math.floor(Number(from)));
    }
    if (to != null && Number.isFinite(Number(to))) {
      where.push('pm.paid_at <= ?');
      params.push(Math.floor(Number(to)));
    }
    if (operatorId != null) {
      where.push('p.operator_id = ?');
      params.push(Number(operatorId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT pm.*,
                rt.start_at  AS rental_start_at,
                rt.end_at    AS rental_end_at,
                rt.status    AS rental_status,
                t.id         AS tenant_id,
                t.full_name  AS tenant_name,
                t.phone      AS tenant_phone,
                r.id         AS room_id,
                r.number     AS room_number,
                r.name       AS room_name,
                p.id         AS property_id,
                p.name       AS property_name
         FROM payments pm
         JOIN rentals rt    ON rt.id = pm.rental_id
         JOIN tenants t     ON t.id  = rt.tenant_id
         JOIN rooms r       ON r.id  = rt.room_id
         JOIN properties p  ON p.id  = r.property_id
         ${whereSql}
         ORDER BY pm.paid_at DESC, pm.id DESC`
      )
      .all(...params);
  }

  getPayment(id) {
    return this.db.prepare('SELECT * FROM payments WHERE id = ?').get(id);
  }

  /**
   * Sum of all payments for a rental (in IDR, integer). Cheap subquery
   * that the rentals list view also uses to show payment status badges.
   */
  sumPayments(rentalId) {
    const r = this.db
      .prepare(
        'SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE rental_id = ?'
      )
      .get(rentalId);
    return r ? Number(r.total) || 0 : 0;
  }

  createPayment({ rentalId, amount, paidAt, method, notes }) {
    if (!rentalId) throw new Error('rentalId wajib diisi');
    const rental = this.getRental(rentalId);
    if (!rental) throw new Error('Sewa tidak ditemukan');
    const amt = normalizePrice(amount);
    if (amt == null || amt <= 0) {
      throw new Error('Nominal pembayaran harus angka > 0');
    }
    const ts = Number.isFinite(Number(paidAt))
      ? Math.floor(Number(paidAt))
      : Math.floor(Date.now() / 1000);
    const info = this.db
      .prepare(
        `INSERT INTO payments (rental_id, amount, paid_at, method, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        rentalId,
        amt,
        ts,
        method ? String(method).trim() : null,
        notes ? String(notes).trim() : null,
        Date.now()
      );
    return this.getPayment(info.lastInsertRowid);
  }

  deletePayment(id) {
    const out = this.db.prepare('DELETE FROM payments WHERE id = ?').run(id);
    return out.changes > 0;
  }

  // ---------- access logs (riwayat buka pintu) ----------

  /**
   * Konteks perangkat untuk access log: kamar vs gerbang, properti/kamar.
   */
  getDeviceAccessContext(deviceId) {
    const lock = this.db
      .prepare(
        `SELECT s.*,
                r.id     AS room_id,
                r.number AS room_number,
                r.name   AS room_name,
                p.id     AS property_id,
                p.name   AS property_name
         FROM smartlocks s
         LEFT JOIN rooms r      ON r.id = s.room_id
         LEFT JOIN properties p ON p.id = r.property_id
         WHERE s.device_id = ?`
      )
      .get(deviceId);
    if (!lock) return null;

    const gate = this.findGateReaderByDevice(deviceId);
    if (gate) {
      return {
        device_id: lock.device_id,
        device_name: lock.tuya_name || lock.name || lock.device_id,
        platform: lock.platform,
        target: 'gate',
        property_id: gate.property_id,
        property_name: gate.property_name,
        room_id: null,
        room_number: null,
        room_name: null,
      };
    }

    return {
      device_id: lock.device_id,
      device_name: lock.tuya_name || lock.name || lock.device_id,
      platform: lock.platform,
      target: lock.room_id ? 'room' : 'unassigned',
      property_id: lock.property_id || null,
      property_name: lock.property_name || null,
      room_id: lock.room_id || null,
      room_number: lock.room_number || null,
      room_name: lock.room_name || null,
    };
  }

  /**
   * Cocokkan PIN di perangkat (kamar atau gerbang) ke sewa/penyewa.
   * Juga mencari PIN historis di known_pins gerbang.
   */
  findAccessByPin(deviceId, pin, { atSec } = {}) {
    if (pin == null || pin === '') return null;
    const pinStr = String(pin);
    const at = Number.isFinite(Number(atSec)) ? Math.floor(Number(atSec)) : null;

    const roomHit = this.db
      .prepare(
        `SELECT rt.id         AS rental_id,
                rt.tenant_id  AS tenant_id,
                rt.room_id    AS room_id,
                t.full_name   AS tenant_name,
                r.number      AS room_number,
                r.name        AS room_name,
                p.id          AS property_id,
                p.name        AS property_name
         FROM rentals rt
         JOIN tenants t ON t.id = rt.tenant_id
         JOIN rooms r   ON r.id = rt.room_id
         JOIN properties p ON p.id = r.property_id
         WHERE rt.pin = ?
           AND (
             rt.pin_device_id = ?
             OR EXISTS (
               SELECT 1 FROM smartlocks s
                WHERE s.device_id = ? AND s.room_id = rt.room_id
             )
           )
         ORDER BY
           CASE
             WHEN ? IS NOT NULL
              AND rt.start_at <= ?
              AND rt.end_at >= ?
             THEN 0 ELSE 1
           END,
           CASE WHEN rt.status = 'active' THEN 0 ELSE 1 END,
           rt.id DESC
         LIMIT 1`
      )
      .get(pinStr, deviceId, deviceId, at, at, at);
    if (roomHit) {
      return { ...roomHit, target: 'room', matched_via: 'room_pin' };
    }

    const gateRows = this.listGatePinSyncForDevice(deviceId);
    for (const row of gateRows) {
      let matched = String(row.pin || '') === pinStr;
      if (!matched && row.known_pins) {
        try {
          const known = JSON.parse(row.known_pins);
          matched = Array.isArray(known) && known.map(String).includes(pinStr);
        } catch (_) {
          matched = false;
        }
      }
      if (!matched) continue;
      const rental = this.getRental(row.rental_id);
      if (!rental) continue;
      return {
        rental_id: rental.id,
        tenant_id: rental.tenant_id,
        tenant_name: rental.tenant_name,
        room_id: rental.room_id,
        room_number: rental.room_number,
        room_name: rental.room_name,
        property_id: rental.property_id,
        property_name: rental.property_name,
        target: 'gate',
        matched_via: 'gate_pin',
      };
    }
    return null;
  }

  insertAccessLog({
    occurredAt,
    deviceId,
    deviceName,
    platform,
    target,
    method,
    actorType,
    success,
    propertyId,
    roomId,
    rentalId,
    tenantId,
    source,
    sourceUid,
    notes,
  }) {
    if (!deviceId) throw new Error('deviceId wajib diisi');
    const ts = Number.isFinite(Number(occurredAt))
      ? Math.floor(Number(occurredAt))
      : Math.floor(Date.now() / 1000);
    const uid = sourceUid ? String(sourceUid) : null;
    if (uid) {
      const existing = this.db
        .prepare('SELECT id FROM access_logs WHERE source_uid = ?')
        .get(uid);
      if (existing) {
        const row = this.getAccessLog(existing.id);
        return row ? { ...row, _created: false } : null;
      }
    }
    const info = this.db
      .prepare(
        `INSERT INTO access_logs (
           occurred_at, device_id, device_name, platform, target, method,
           actor_type, success, property_id, room_id, rental_id, tenant_id,
           source, source_uid, notes, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ts,
        String(deviceId),
        deviceName || null,
        platform || null,
        target || 'unknown',
        method || 'unknown',
        actorType || 'unknown',
        success === false || success === 0 ? 0 : 1,
        propertyId != null ? Number(propertyId) : null,
        roomId != null ? Number(roomId) : null,
        rentalId != null ? Number(rentalId) : null,
        tenantId != null ? Number(tenantId) : null,
        source || null,
        uid,
        notes || null,
        Date.now()
      );
    const row = this.getAccessLog(info.lastInsertRowid);
    return row ? { ...row, _created: true } : null;
  }

  getAccessLog(id) {
    return this.db.prepare('SELECT * FROM access_logs WHERE id = ?').get(id);
  }

  /**
   * Detailed access log list with tenant / property / room labels.
   * from/to are inclusive unix-seconds.
   */
  listAccessLogsDetailed({
    from,
    to,
    propertyId,
    tenantId,
    deviceId,
    target,
    method,
    operatorId,
    limit,
  } = {}) {
    const where = [];
    const params = [];
    if (from != null && Number.isFinite(Number(from))) {
      where.push('al.occurred_at >= ?');
      params.push(Math.floor(Number(from)));
    }
    if (to != null && Number.isFinite(Number(to))) {
      where.push('al.occurred_at <= ?');
      params.push(Math.floor(Number(to)));
    }
    if (propertyId != null && Number.isFinite(Number(propertyId))) {
      where.push('al.property_id = ?');
      params.push(Number(propertyId));
    }
    if (tenantId != null && Number.isFinite(Number(tenantId))) {
      // Sebagian entri hanya menyimpan rental_id, penyewanya lewat rentals.
      where.push('(al.tenant_id = ? OR rt.tenant_id = ?)');
      params.push(Number(tenantId), Number(tenantId));
    }
    if (deviceId) {
      where.push('al.device_id = ?');
      params.push(String(deviceId));
    }
    if (target) {
      where.push('al.target = ?');
      params.push(String(target));
    }
    if (method) {
      where.push('al.method = ?');
      params.push(String(method));
    }
    if (operatorId != null) {
      where.push(
        '(p.operator_id = ? OR pr.operator_id = ? OR EXISTS (SELECT 1 FROM properties px WHERE px.id = al.property_id AND px.operator_id = ?))'
      );
      params.push(Number(operatorId), Number(operatorId), Number(operatorId));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const lim =
      limit != null && Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.min(Math.floor(Number(limit)), 2000)
        : 500;
    return this.db
      .prepare(
        `SELECT al.*,
                COALESCE(t.full_name, tn.full_name) AS tenant_name,
                COALESCE(p.name, pr.name) AS property_name,
                COALESCE(r.number, rm.number) AS room_number,
                COALESCE(r.name, rm.name) AS room_name
         FROM access_logs al
         LEFT JOIN tenants t    ON t.id  = al.tenant_id
         LEFT JOIN rentals rt   ON rt.id = al.rental_id
         LEFT JOIN tenants tn   ON tn.id = rt.tenant_id
         LEFT JOIN rooms r      ON r.id  = al.room_id
         LEFT JOIN rooms rm     ON rm.id = rt.room_id
         LEFT JOIN properties p ON p.id  = al.property_id
         LEFT JOIN properties pr ON pr.id = COALESCE(r.property_id, rm.property_id)
         ${whereSql}
         ORDER BY al.occurred_at DESC, al.id DESC
         LIMIT ${lim}`
      )
      .all(...params);
  }

  /**
   * Pilihan filter Access Log: smartlock & penyewa yang benar-benar punya
   * entri. Diambil dari seluruh tabel, bukan hasil filter, supaya opsinya
   * tidak ikut hilang saat filter dipersempit.
   */
  listAccessLogDevices({ operatorId } = {}) {
    if (operatorId != null) {
      return this.db
        .prepare(
          `SELECT al.device_id AS device_id,
                  COALESCE(MAX(NULLIF(s.name, '')),
                           MAX(NULLIF(s.tuya_name, '')),
                           MAX(NULLIF(al.device_name, '')),
                           al.device_id) AS name,
                  COUNT(*) AS n
           FROM access_logs al
           LEFT JOIN smartlocks s ON s.device_id = al.device_id
           LEFT JOIN rooms r ON r.id = s.room_id
           LEFT JOIN properties p ON p.id = COALESCE(al.property_id, r.property_id)
           WHERE p.operator_id = ?
           GROUP BY al.device_id
           ORDER BY name COLLATE NOCASE`
        )
        .all(Number(operatorId));
    }
    return this.db
      .prepare(
        `SELECT al.device_id AS device_id,
                COALESCE(MAX(NULLIF(s.name, '')),
                         MAX(NULLIF(s.tuya_name, '')),
                         MAX(NULLIF(al.device_name, '')),
                         al.device_id) AS name,
                COUNT(*) AS n
         FROM access_logs al
         LEFT JOIN smartlocks s ON s.device_id = al.device_id
         GROUP BY al.device_id
         ORDER BY name COLLATE NOCASE`
      )
      .all();
  }

  listAccessLogTenants({ operatorId } = {}) {
    if (operatorId != null) {
      return this.db
        .prepare(
          `SELECT tid AS tenant_id, MAX(full_name) AS name, COUNT(*) AS n
           FROM (
             SELECT COALESCE(al.tenant_id, rt.tenant_id) AS tid,
                    COALESCE(t.full_name, tn.full_name) AS full_name
             FROM access_logs al
             LEFT JOIN tenants t  ON t.id  = al.tenant_id
             LEFT JOIN rentals rt ON rt.id = al.rental_id
             LEFT JOIN tenants tn ON tn.id = rt.tenant_id
             LEFT JOIN rooms rm ON rm.id = COALESCE(al.room_id, rt.room_id)
             LEFT JOIN properties p ON p.id = COALESCE(al.property_id, rm.property_id)
             WHERE p.operator_id = ?
           )
           WHERE tid IS NOT NULL
           GROUP BY tid
           ORDER BY name COLLATE NOCASE`
        )
        .all(Number(operatorId));
    }
    return this.db
      .prepare(
        `SELECT tid AS tenant_id, MAX(full_name) AS name, COUNT(*) AS n
         FROM (
           SELECT COALESCE(al.tenant_id, rt.tenant_id) AS tid,
                  COALESCE(t.full_name, tn.full_name) AS full_name
           FROM access_logs al
           LEFT JOIN tenants t  ON t.id  = al.tenant_id
           LEFT JOIN rentals rt ON rt.id = al.rental_id
           LEFT JOIN tenants tn ON tn.id = rt.tenant_id
         )
         WHERE tid IS NOT NULL
         GROUP BY tid
         ORDER BY name COLLATE NOCASE`
      )
      .all();
  }

  countAccessLogs({ from, to, operatorId } = {}) {
    if (operatorId != null) {
      const where = ['(p.operator_id = ? OR pr.operator_id = ?)'];
      const params = [Number(operatorId), Number(operatorId)];
      if (from != null && Number.isFinite(Number(from))) {
        where.push('al.occurred_at >= ?');
        params.push(Math.floor(Number(from)));
      }
      if (to != null && Number.isFinite(Number(to))) {
        where.push('al.occurred_at <= ?');
        params.push(Math.floor(Number(to)));
      }
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM access_logs al
           LEFT JOIN rooms r ON r.id = al.room_id
           LEFT JOIN rentals rt ON rt.id = al.rental_id
           LEFT JOIN rooms rm ON rm.id = rt.room_id
           LEFT JOIN properties p ON p.id = al.property_id
           LEFT JOIN properties pr ON pr.id = COALESCE(r.property_id, rm.property_id)
           WHERE ${where.join(' AND ')}`
        )
        .get(...params);
      return row ? Number(row.n) || 0 : 0;
    }
    const where = [];
    const params = [];
    if (from != null && Number.isFinite(Number(from))) {
      where.push('occurred_at >= ?');
      params.push(Math.floor(Number(from)));
    }
    if (to != null && Number.isFinite(Number(to))) {
      where.push('occurred_at <= ?');
      params.push(Math.floor(Number(to)));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM access_logs ${whereSql}`)
      .get(...params);
    return row ? Number(row.n) || 0 : 0;
  }

  // ---------- Midtrans payment intents (QRIS) ----------

  createPaymentIntent({
    orderId,
    rentalId,
    periodIndex,
    periodLabel,
    amount,
    transactionId,
    qrUrl,
    status,
    rawResponse,
  }) {
    if (!orderId) throw new Error('orderId wajib');
    if (!rentalId) throw new Error('rentalId wajib');
    const amt = normalizePrice(amount);
    if (amt == null || amt <= 0) {
      throw new Error('Nominal intent harus angka > 0');
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO payment_intents
           (order_id, rental_id, period_index, period_label, amount,
            transaction_id, qr_url, status, payment_id, raw_response,
            created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        String(orderId),
        Number(rentalId),
        periodIndex == null ? null : Number(periodIndex),
        periodLabel ? String(periodLabel) : null,
        amt,
        transactionId ? String(transactionId) : null,
        qrUrl ? String(qrUrl) : null,
        status ? String(status) : 'pending',
        rawResponse != null ? JSON.stringify(rawResponse) : null,
        now,
        now
      );
    return this.getPaymentIntentByOrderId(orderId);
  }

  getPaymentIntentByOrderId(orderId) {
    return this.db
      .prepare('SELECT * FROM payment_intents WHERE order_id = ?')
      .get(String(orderId));
  }

  findPendingPaymentIntent({ rentalId, periodIndex, amount }) {
    const amt = normalizePrice(amount);
    // Reuse QR that is still pending and less than 14 minutes old
    // (Midtrans QRIS typically expires ~15 min).
    const cutoff = Date.now() - 14 * 60 * 1000;
    if (periodIndex == null) {
      return this.db
        .prepare(
          `SELECT * FROM payment_intents
            WHERE rental_id = ?
              AND period_index IS NULL
              AND amount = ?
              AND status = 'pending'
              AND created_at >= ?
            ORDER BY created_at DESC
            LIMIT 1`
        )
        .get(Number(rentalId), amt, cutoff);
    }
    return this.db
      .prepare(
        `SELECT * FROM payment_intents
          WHERE rental_id = ?
            AND period_index = ?
            AND amount = ?
            AND status = 'pending'
            AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT 1`
      )
      .get(Number(rentalId), Number(periodIndex), amt, cutoff);
  }

  updatePaymentIntent(orderId, patch = {}) {
    const row = this.getPaymentIntentByOrderId(orderId);
    if (!row) return null;
    const next = {
      transaction_id:
        patch.transactionId !== undefined
          ? patch.transactionId
          : row.transaction_id,
      qr_url: patch.qrUrl !== undefined ? patch.qrUrl : row.qr_url,
      status: patch.status !== undefined ? patch.status : row.status,
      payment_id:
        patch.paymentId !== undefined ? patch.paymentId : row.payment_id,
      raw_response:
        patch.rawResponse !== undefined
          ? JSON.stringify(patch.rawResponse)
          : row.raw_response,
      updated_at: Date.now(),
    };
    this.db
      .prepare(
        `UPDATE payment_intents
            SET transaction_id = ?, qr_url = ?, status = ?,
                payment_id = ?, raw_response = ?, updated_at = ?
          WHERE order_id = ?`
      )
      .run(
        next.transaction_id,
        next.qr_url,
        next.status,
        next.payment_id,
        next.raw_response,
        next.updated_at,
        String(orderId)
      );
    return this.getPaymentIntentByOrderId(orderId);
  }

  // ---------- app settings (key/value) ----------

  /**
   * Secret express-session yang stabil lintas restart. Tanpa ini server
   * membuat secret random tiap boot → semua pengguna ter-logout.
   * Dipakai hanya kalau SESSION_SECRET tidak di-set di .env.
   */
  getOrCreateSessionSecret() {
    const existing = this.getSetting('session.secret');
    if (existing) return existing;
    const secret = require('node:crypto').randomBytes(32).toString('hex');
    this.setSetting('session.secret', secret);
    return secret;
  }

  /** Returns the raw string value for a setting, or null. */
  getSetting(key) {
    const row = this.db
      .prepare('SELECT value FROM app_settings WHERE key = ?')
      .get(key);
    return row && row.value != null ? String(row.value) : null;
  }

  /**
   * Returns all settings whose key starts with `prefix` (e.g. "tuya.")
   * as a flat object keyed by the part after the prefix.
   *   getSettingsByPrefix('tuya.') → { base_url: '…', client_id: '…' }
   */
  getSettingsByPrefix(prefix) {
    const rows = this.db
      .prepare(
        'SELECT key, value, updated_at FROM app_settings WHERE key LIKE ? ORDER BY key'
      )
      .all(`${prefix}%`);
    const out = {};
    let latestUpdatedAt = 0;
    for (const r of rows) {
      const short = String(r.key).slice(prefix.length);
      out[short] = r.value;
      if (r.updated_at > latestUpdatedAt) latestUpdatedAt = r.updated_at;
    }
    return { values: out, updated_at: latestUpdatedAt || null };
  }

  /** Set a single setting. Passing value === null/undefined deletes it. */
  setSetting(key, value) {
    if (value === null || value === undefined || value === '') {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(key);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value      = excluded.value,
           updated_at = excluded.updated_at`
      )
      .run(key, String(value), Date.now());
  }

  /**
   * Bulk update settings under a prefix. Values that are `undefined`
   * are left untouched (partial update); values that are `null` or `''`
   * delete the existing row; other values are upserted.
   */
  upsertSettings(prefix, partial) {
    if (!partial || typeof partial !== 'object') return;
    const tx = this.db.transaction((entries) => {
      for (const [k, v] of entries) {
        if (v === undefined) continue;
        this.setSetting(prefix + k, v);
      }
    });
    tx(Object.entries(partial));
  }

  // ---------- multi-tenant operators ----------

  listOperators() {
    return this.db
      .prepare(
        `SELECT o.*,
                (SELECT COUNT(*) FROM properties p WHERE p.operator_id = o.id) AS property_count,
                (SELECT COUNT(*) FROM operator_users u WHERE u.operator_id = o.id) AS user_count
         FROM operators o
         ORDER BY o.name COLLATE NOCASE`
      )
      .all();
  }

  getOperator(id) {
    return this.db.prepare('SELECT * FROM operators WHERE id = ?').get(Number(id));
  }

  getOperatorBySlug(slug) {
    const s = normalizeSlug(slug);
    if (!s) return null;
    return this.db.prepare('SELECT * FROM operators WHERE slug = ?').get(s);
  }

  createOperator({ name, slug }) {
    if (!name || !String(name).trim()) throw new Error('Nama operator wajib');
    const slugNorm = normalizeSlug(slug) || normalizeSlug(name);
    if (!slugNorm) throw new Error('Slug operator wajib');
    const info = this.db
      .prepare(
        'INSERT INTO operators (name, slug, created_at) VALUES (?, ?, ?)'
      )
      .run(String(name).trim(), slugNorm, Date.now());
    return this.getOperator(info.lastInsertRowid);
  }

  getOperatorUserByUsername(username) {
    if (!username) return null;
    return this.db
      .prepare(
        `SELECT u.*, o.name AS operator_name, o.slug AS operator_slug
         FROM operator_users u
         JOIN operators o ON o.id = u.operator_id
         WHERE lower(u.username) = lower(?)`
      )
      .get(String(username).trim());
  }

  getOperatorUser(id) {
    return this.db
      .prepare(
        `SELECT u.*, o.name AS operator_name, o.slug AS operator_slug
         FROM operator_users u
         JOIN operators o ON o.id = u.operator_id
         WHERE u.id = ?`
      )
      .get(Number(id));
  }

  listOperatorUsers({ operatorId } = {}) {
    if (operatorId != null) {
      return this.db
        .prepare(
          `SELECT u.id, u.operator_id, u.username, u.full_name, u.role, u.nav_json,
                  u.created_at, o.name AS operator_name, o.slug AS operator_slug
           FROM operator_users u
           JOIN operators o ON o.id = u.operator_id
           WHERE u.operator_id = ?
           ORDER BY u.username COLLATE NOCASE`
        )
        .all(Number(operatorId));
    }
    return this.db
      .prepare(
        `SELECT u.id, u.operator_id, u.username, u.full_name, u.role, u.nav_json,
                u.created_at, o.name AS operator_name, o.slug AS operator_slug
         FROM operator_users u
         JOIN operators o ON o.id = u.operator_id
         ORDER BY o.name COLLATE NOCASE, u.username COLLATE NOCASE`
      )
      .all();
  }

  countOwners(operatorId) {
    return this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM operator_users
          WHERE operator_id = ? AND lower(role) IN ('owner', 'admin', 'property_admin')`
      )
      .get(Number(operatorId)).c;
  }

  createOperatorUser({
    operatorId,
    username,
    passwordHash,
    fullName,
    role,
    navJson,
  }) {
    if (!operatorId) throw new Error('operatorId wajib');
    if (!username || !String(username).trim()) throw new Error('username wajib');
    if (!passwordHash) throw new Error('passwordHash wajib');
    const uname = String(username).trim().toLowerCase();
    if (this.getOperatorUserByUsername(uname)) {
      const err = new Error('Username sudah dipakai');
      err.status = 409;
      throw err;
    }
    const nav =
      navJson == null
        ? null
        : typeof navJson === 'string'
          ? navJson
          : JSON.stringify(navJson);
    const info = this.db
      .prepare(
        `INSERT INTO operator_users
           (operator_id, username, password_hash, full_name, role, nav_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        Number(operatorId),
        uname,
        String(passwordHash),
        fullName ? String(fullName).trim() : null,
        role || 'operator',
        nav,
        Date.now()
      );
    return this.getOperatorUser(info.lastInsertRowid);
  }

  updateOperatorUser(id, patch = {}) {
    const existing = this.getOperatorUser(id);
    if (!existing) throw new Error('User tidak ditemukan');
    const nextUser =
      patch.username !== undefined
        ? String(patch.username).trim().toLowerCase()
        : existing.username;
    if (!nextUser) throw new Error('Username wajib');
    if (nextUser !== existing.username) {
      const clash = this.getOperatorUserByUsername(nextUser);
      if (clash && clash.id !== Number(id)) {
        const err = new Error('Username sudah dipakai');
        err.status = 409;
        throw err;
      }
    }
    let navJson = existing.nav_json;
    if (patch.navJson !== undefined) {
      if (patch.navJson == null) navJson = null;
      else if (typeof patch.navJson === 'string') navJson = patch.navJson;
      else navJson = JSON.stringify(patch.navJson);
    }
    this.db
      .prepare(
        `UPDATE operator_users
            SET username = ?,
                full_name = ?,
                role = ?,
                password_hash = ?,
                nav_json = ?,
                operator_id = ?
          WHERE id = ?`
      )
      .run(
        nextUser,
        patch.fullName !== undefined
          ? patch.fullName
            ? String(patch.fullName).trim()
            : null
          : existing.full_name,
        patch.role !== undefined ? String(patch.role) : existing.role,
        patch.passwordHash !== undefined
          ? String(patch.passwordHash)
          : existing.password_hash,
        navJson,
        patch.operatorId !== undefined
          ? Number(patch.operatorId)
          : existing.operator_id,
        Number(id)
      );
    return this.getOperatorUser(id);
  }

  deleteOperatorUser(id) {
    const existing = this.getOperatorUser(id);
    if (!existing) return false;
    this.db.prepare('DELETE FROM operator_users WHERE id = ?').run(Number(id));
    return true;
  }

  /**
   * Ensure each property has an operator workspace + login.
   * Idempotent. Default password hash supplied by caller.
   */
  ensureOperatorsSeeded({ defaultPasswordHash, defaultPasswordHint = 'luckey123' } = {}) {
    if (!defaultPasswordHash) throw new Error('defaultPasswordHash wajib');
    const properties = this.db
      .prepare('SELECT * FROM properties ORDER BY id')
      .all();
    const created = [];
    for (const prop of properties) {
      let operatorId = prop.operator_id;
      let operator = operatorId ? this.getOperator(operatorId) : null;
      if (!operator) {
        const slug =
          normalizeSlug(prop.slug) ||
          normalizeSlug(prop.name) ||
          `operator-${prop.id}`;
        operator = this.getOperatorBySlug(slug);
        if (!operator) {
          operator = this.createOperator({
            name: prop.name,
            slug,
          });
          created.push({ type: 'operator', slug: operator.slug });
        }
        this.updateProperty(prop.id, { operatorId: operator.id });
        operatorId = operator.id;
      }

      const username = operator.slug;
      let user = this.getOperatorUserByUsername(username);
      if (!user) {
        user = this.createOperatorUser({
          operatorId: operator.id,
          username,
          passwordHash: defaultPasswordHash,
          fullName: `${operator.name} Owner`,
          role: 'owner',
        });
        created.push({
          type: 'user',
          username: user.username,
          password: defaultPasswordHint,
          operator: operator.name,
          role: 'owner',
        });
      } else if (user.role === 'operator' || !user.role) {
        // Seed lama: satu akun = admin workspace → naikkan ke owner.
        this.db
          .prepare('UPDATE operator_users SET role = ? WHERE id = ?')
          .run('owner', user.id);
      }

      // Backfill penyewa yang sudah punya sewa di properti ini.
      this.db
        .prepare(
          `UPDATE tenants
              SET operator_id = ?
            WHERE operator_id IS NULL
              AND id IN (
                SELECT rt.tenant_id FROM rentals rt
                JOIN rooms r ON r.id = rt.room_id
                WHERE r.property_id = ?
              )`
        )
        .run(operator.id, prop.id);
    }
    return { operators: this.listOperators(), created };
  }

  propertyBelongsToOperator(propertyId, operatorId) {
    const p = this.getProperty(propertyId);
    if (!p) return false;
    if (operatorId == null) return true;
    return Number(p.operator_id) === Number(operatorId);
  }

  tenantBelongsToOperator(tenantId, operatorId) {
    const t = this.getTenant(tenantId);
    if (!t) return false;
    if (operatorId == null) return true;
    if (t.operator_id != null && Number(t.operator_id) === Number(operatorId)) {
      return true;
    }
    const row = this.db
      .prepare(
        `SELECT 1 AS ok
           FROM rentals rt
           JOIN rooms r ON r.id = rt.room_id
           JOIN properties p ON p.id = r.property_id
          WHERE rt.tenant_id = ? AND p.operator_id = ?
          LIMIT 1`
      )
      .get(Number(tenantId), Number(operatorId));
    return Boolean(row);
  }

  /**
   * Properties that can appear on the Luckey customer marketplace
   * (at least one room with daily price).
   */
  listBookableProperties() {
    return this.db
      .prepare(
        `SELECT p.*,
                (SELECT COUNT(*) FROM rooms r
                  WHERE r.property_id = p.id
                    AND r.price_daily IS NOT NULL
                    AND r.price_daily > 0) AS room_count,
                (SELECT MIN(r.price_daily) FROM rooms r
                  WHERE r.property_id = p.id
                    AND r.price_daily IS NOT NULL
                    AND r.price_daily > 0) AS price_from
         FROM properties p
         WHERE EXISTS (
           SELECT 1 FROM rooms r
            WHERE r.property_id = p.id
              AND r.price_daily IS NOT NULL
              AND r.price_daily > 0
         )
         ORDER BY
           CASE WHEN lower(COALESCE(p.slug, '')) = 'm-stay'
                      OR lower(p.name) = 'm-stay' THEN 0 ELSE 1 END,
           p.name COLLATE NOCASE`
      )
      .all();
  }

  resolvePropertyRef(ref) {
    if (ref == null || ref === '') return null;
    const raw = String(ref).trim();
    if (/^\d+$/.test(raw)) return this.getProperty(Number(raw));
    return this.getPropertyBySlug(raw);
  }

  // ---------- Luckey marketplace customers (akun /book) ----------

  getCustomer(id) {
    return this.db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(id));
  }

  listCustomers() {
    return this.db
      .prepare(
        `SELECT c.id, c.email, c.full_name, c.phone, c.address, c.nik,
                c.ktp_path, c.selfie_path, c.email_verified_at, c.tenant_id,
                c.created_at,
                (SELECT COUNT(*) FROM bookings b WHERE b.customer_id = c.id) AS booking_count,
                (SELECT COUNT(*) FROM bookings b
                  WHERE b.customer_id = c.id
                    AND b.status IN ('paid', 'checked_in', 'checked_out')) AS paid_booking_count,
                t.full_name AS tenant_name
         FROM customers c
         LEFT JOIN tenants t ON t.id = c.tenant_id
         WHERE c.password_hash IS NOT NULL
           AND c.password_hash != '!'
         ORDER BY c.created_at DESC`
      )
      .all();
  }

  getCustomerByEmail(email) {
    const e = normalizeEmail(email);
    if (!e) return null;
    return this.db
      .prepare('SELECT * FROM customers WHERE lower(trim(email)) = ?')
      .get(e);
  }

  getCustomerByVerifyToken(token) {
    if (!token) return null;
    return this.db
      .prepare('SELECT * FROM customers WHERE email_verify_token = ?')
      .get(String(token));
  }

  isCustomerEmailVerified(customer) {
    return Boolean(customer && customer.email_verified_at);
  }

  createCustomer({
    email,
    passwordHash,
    fullName,
    phone,
    address,
    nik,
    ktpPath,
    selfiePath,
    tenantId,
    emailVerifiedAt,
  }) {
    const emailNorm = normalizeEmail(email);
    if (!emailNorm) throw new Error('Email wajib diisi');
    if (!passwordHash) throw new Error('Password wajib');
    const name = fullName && String(fullName).trim();
    if (!name) throw new Error('Nama lengkap wajib diisi');
    const existing = this.getCustomerByEmail(emailNorm);
    if (existing && existing.password_hash !== '!') {
      if (this.isCustomerEmailVerified(existing)) {
        const err = new Error('Email sudah terdaftar');
        err.status = 409;
        throw err;
      }
      const err = new Error('Email belum diverifikasi. Lanjutkan daftar untuk kirim ulang link.');
      err.status = 409;
      err.code = 'email_pending_verification';
      throw err;
    }
    const info = this.db
      .prepare(
        `INSERT INTO customers
           (email, password_hash, full_name, phone, address, nik, ktp_path, selfie_path,
            email_verified_at, email_verify_token, email_verify_expires_at, tenant_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`
      )
      .run(
        emailNorm,
        String(passwordHash),
        name,
        phone || null,
        address || null,
        nik || null,
        ktpPath || null,
        selfiePath || null,
        emailVerifiedAt != null ? Number(emailVerifiedAt) : null,
        tenantId != null ? Number(tenantId) : null,
        Date.now()
      );
    return this.getCustomer(info.lastInsertRowid);
  }

  setCustomerEmailVerification(customerId, { token, expiresAt }) {
    this.db
      .prepare(
        `UPDATE customers
            SET email_verify_token = ?,
                email_verify_expires_at = ?,
                email_verified_at = NULL
          WHERE id = ?`
      )
      .run(String(token), Number(expiresAt), Number(customerId));
    return this.getCustomer(customerId);
  }

  markCustomerEmailVerified(customerId) {
    this.db
      .prepare(
        `UPDATE customers
            SET email_verified_at = ?,
                email_verify_token = NULL,
                email_verify_expires_at = NULL
          WHERE id = ?`
      )
      .run(Date.now(), Number(customerId));
    return this.getCustomer(customerId);
  }

  updateCustomer(id, patch) {
    const existing = this.getCustomer(id);
    if (!existing) throw new Error('Akun tidak ditemukan');
    const merged = {
      full_name:
        patch.fullName !== undefined
          ? String(patch.fullName).trim()
          : existing.full_name,
      address: patch.address !== undefined ? patch.address : existing.address,
      nik: patch.nik !== undefined ? patch.nik : existing.nik,
      phone: patch.phone !== undefined ? patch.phone : existing.phone,
      email:
        patch.email !== undefined
          ? normalizeEmail(patch.email)
          : existing.email,
      ktp_path:
        patch.ktpPath !== undefined ? patch.ktpPath : existing.ktp_path,
      selfie_path:
        patch.selfiePath !== undefined
          ? patch.selfiePath
          : existing.selfie_path,
      password_hash:
        patch.passwordHash !== undefined
          ? patch.passwordHash
          : existing.password_hash,
      tenant_id:
        patch.tenantId !== undefined ? patch.tenantId : existing.tenant_id,
    };
    if (!merged.full_name) throw new Error('Nama lengkap wajib diisi');
    if (!merged.email) throw new Error('Email wajib diisi');
    if (
      merged.email !== existing.email &&
      this.getCustomerByEmail(merged.email) &&
      this.getCustomerByEmail(merged.email).id !== Number(id)
    ) {
      const other = this.getCustomerByEmail(merged.email);
      if (other && this.isCustomerEmailVerified(other) && other.password_hash !== '!') {
        const err = new Error('Email sudah terdaftar');
        err.status = 409;
        throw err;
      }
      if (other && other.password_hash !== '!') {
        const err = new Error('Email itu masih menunggu verifikasi di akun lain');
        err.status = 409;
        throw err;
      }
    }
    this.db
      .prepare(
        `UPDATE customers
            SET full_name = ?, address = ?, nik = ?, phone = ?, email = ?,
                ktp_path = ?, selfie_path = ?, password_hash = ?, tenant_id = ?
          WHERE id = ?`
      )
      .run(
        merged.full_name,
        merged.address,
        merged.nik,
        merged.phone,
        merged.email,
        merged.ktp_path,
        merged.selfie_path,
        merged.password_hash,
        merged.tenant_id != null ? Number(merged.tenant_id) : null,
        Number(id)
      );
    const updated = this.getCustomer(id);
    // Sync profil ke penyewa terhubung (kalau sudah jadi penyewa).
    if (updated.tenant_id) {
      try {
        this.updateTenant(updated.tenant_id, {
          fullName: updated.full_name,
          address: updated.address,
          nik: updated.nik,
          phone: updated.phone,
          email: updated.email,
          ktpPath: updated.ktp_path,
          selfiePath: updated.selfie_path,
        });
      } catch (e) {
        console.warn('[customers] sync tenant profile:', e.message);
      }
    }
    return updated;
  }

  /**
   * Hapus akun Luckey (/book). Tolak jika masih sewa aktif atau booking
   * pending/paid/checked_in. Soft-delete (password '!') supaya riwayat
   * booking checked_out tetap aman di FK; email diganti agar bisa daftar ulang.
   */
  deleteCustomer(id) {
    const existing = this.getCustomer(id);
    if (!existing) {
      const err = new Error('Akun tidak ditemukan');
      err.status = 404;
      throw err;
    }

    if (existing.tenant_id) {
      this.expirePastDueRentals();
      const active = this.db
        .prepare(
          `SELECT id FROM rentals
            WHERE tenant_id = ? AND status = 'active'
            LIMIT 1`
        )
        .get(Number(existing.tenant_id));
      if (active) {
        const err = new Error(
          'Akun masih punya sewa aktif. Kosongkan/akhiri sewa dulu di Manajemen Sewa.'
        );
        err.status = 409;
        throw err;
      }
    }

    const openBooking = this.db
      .prepare(
        `SELECT id, status FROM bookings
          WHERE customer_id = ?
            AND status IN ('pending_payment', 'paid', 'checked_in')
          LIMIT 1`
      )
      .get(Number(id));
    if (openBooking) {
      const err = new Error(
        `Akun masih punya booking #${openBooking.id} (${openBooking.status}). Batalkan atau selesaikan dulu.`
      );
      err.status = 409;
      throw err;
    }

    const tombstone = `deleted+${id}.${Date.now()}@invalid.local`;
    this.db
      .prepare(
        `UPDATE customers
            SET password_hash = '!',
                email = ?,
                email_verify_token = NULL,
                email_verify_expires_at = NULL
          WHERE id = ?`
      )
      .run(tombstone, Number(id));
    return true;
  }

  /**
   * Promote / link customer → penyewa (tenants). Dipanggil saat booking lunas.
   * operatorId dari properti booking supaya muncul di Data penyewa workspace itu.
   */
  ensureTenantFromCustomer(customerId, { operatorId } = {}) {
    const customer = this.getCustomer(customerId);
    if (!customer) throw new Error('Akun tidak ditemukan');
    if (customer.tenant_id) {
      const t = this.getTenant(customer.tenant_id);
      if (t) {
        if (
          operatorId != null &&
          (t.operator_id == null || t.operator_id === '')
        ) {
          this.db
            .prepare('UPDATE tenants SET operator_id = ? WHERE id = ?')
            .run(Number(operatorId), t.id);
          return this.getTenant(t.id);
        }
        return t;
      }
    }
    const byEmail = customer.email ? this.getTenantByEmail(customer.email) : null;
    if (byEmail) {
      if (
        operatorId != null &&
        (byEmail.operator_id == null || byEmail.operator_id === '')
      ) {
        this.db
          .prepare('UPDATE tenants SET operator_id = ? WHERE id = ?')
          .run(Number(operatorId), byEmail.id);
      }
      this.updateCustomer(customer.id, { tenantId: byEmail.id });
      return this.getTenant(byEmail.id);
    }
    const tenant = this.createTenant({
      fullName: customer.full_name,
      address: customer.address,
      nik: customer.nik,
      phone: customer.phone,
      email: customer.email,
      ktpPath: customer.ktp_path,
      selfiePath: customer.selfie_path,
      notes: 'Dari booking Luckey',
      operatorId: operatorId != null ? Number(operatorId) : null,
    });
    this.updateCustomer(customer.id, { tenantId: tenant.id });
    return tenant;
  }

  /** @deprecated */
  createMarketplaceTenant(opts) {
    return this.createCustomer(opts);
  }

  // ---------- Luckey short-stay bookings ----------

  getBooking(id) {
    return this.db
      .prepare(
        `SELECT b.*,
                p.name AS property_name,
                p.slug AS property_slug,
                p.address AS property_address,
                c.full_name AS guest_name,
                c.email AS guest_email,
                c.phone AS guest_phone,
                c.nik AS guest_nik,
                c.address AS guest_address,
                c.ktp_path AS guest_ktp_path,
                c.selfie_path AS guest_selfie_path,
                r.number AS room_number,
                r.name AS room_name,
                r.price_daily AS room_price_daily
         FROM bookings b
         JOIN properties p ON p.id = b.property_id
         JOIN customers c ON c.id = b.customer_id
         LEFT JOIN rooms r ON r.id = b.room_id
         WHERE b.id = ?`
      )
      .get(Number(id));
  }

  getBookingByQrToken(token) {
    if (!token) return null;
    const row = this.db
      .prepare('SELECT id FROM bookings WHERE qr_token = ?')
      .get(String(token));
    return row ? this.getBooking(row.id) : null;
  }

  listBookingsForCustomer(customerId, { propertyId } = {}) {
    const params = [Number(customerId)];
    let sql = `
      SELECT b.*,
             p.name AS property_name,
             r.number AS room_number,
             r.name AS room_name
      FROM bookings b
      JOIN properties p ON p.id = b.property_id
      LEFT JOIN rooms r ON r.id = b.room_id
      WHERE b.customer_id = ?`;
    if (propertyId != null) {
      sql += ' AND b.property_id = ?';
      params.push(Number(propertyId));
    }
    sql += ' ORDER BY b.created_at DESC';
    return this.db.prepare(sql).all(...params);
  }

  /**
   * Booking marketplace untuk admin/workspace (konfirmasi transfer bank).
   */
  listBookings({ operatorId, status, statuses } = {}) {
    const where = [];
    const params = [];
    if (operatorId != null) {
      where.push('p.operator_id = ?');
      params.push(Number(operatorId));
    }
    if (statuses && Array.isArray(statuses) && statuses.length) {
      where.push(`b.status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses.map(String));
    } else if (status) {
      where.push('b.status = ?');
      params.push(String(status));
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT b.*,
                p.name AS property_name,
                p.slug AS property_slug,
                p.operator_id AS operator_id,
                c.full_name AS guest_name,
                c.email AS guest_email,
                c.phone AS guest_phone,
                r.number AS room_number,
                r.name AS room_name
         FROM bookings b
         JOIN properties p ON p.id = b.property_id
         JOIN customers c ON c.id = b.customer_id
         LEFT JOIN rooms r ON r.id = b.room_id
         ${clause}
         ORDER BY
           CASE b.status
             WHEN 'awaiting_confirmation' THEN 0
             WHEN 'pending_payment' THEN 1
             WHEN 'paid' THEN 2
             WHEN 'checked_in' THEN 3
             ELSE 4
           END,
           b.created_at DESC,
           b.id DESC`
      )
      .all(...params);
  }

  /** @deprecated use listBookingsForCustomer */
  listBookingsForTenant(tenantId, opts) {
    // Legacy: tenantId arg may actually be customer id from old callers.
    return this.listBookingsForCustomer(tenantId, opts);
  }

  /** @deprecated use listBookingsForCustomer */
  listBookingsForGuest(guestId, opts) {
    return this.listBookingsForCustomer(guestId, opts);
  }

  /**
   * Occupancy intervals for one room in [fromSec, toSec).
   * Sources match listAvailableRooms holds: active rentals + paid/checked_in bookings.
   * start/end are unix seconds; end is exclusive (checkout morning = free that day).
   */
  listRoomOccupancy({ roomId, fromSec, toSec } = {}) {
    const rid = Number(roomId);
    const from = Number(fromSec);
    const to = Number(toSec);
    if (!Number.isFinite(rid) || !Number.isFinite(from) || !Number.isFinite(to)) {
      throw Object.assign(new Error('roomId, from, to wajib'), { status: 400 });
    }
    if (to <= from) {
      throw Object.assign(new Error('to harus setelah from'), { status: 400 });
    }
    if (!this.getRoom(rid)) {
      throw Object.assign(new Error('Kamar tidak ditemukan'), { status: 404 });
    }

    const rentals = this.db
      .prepare(
        `SELECT rt.id, rt.start_at, rt.end_at, rt.status,
                t.full_name AS label
           FROM rentals rt
           JOIN tenants t ON t.id = rt.tenant_id
          WHERE rt.room_id = ?
            AND rt.status = 'active'
            AND rt.start_at < ?
            AND rt.end_at > ?
          ORDER BY rt.start_at ASC`
      )
      .all(rid, to, from)
      .map((row) => ({
        start: Number(row.start_at),
        end: Number(row.end_at),
        source: 'rental',
        label: row.label || 'Sewa',
        ref_id: row.id,
        status: row.status,
      }));

    const fromMs = from * 1000;
    const toMs = to * 1000;
    const bookings = this.db
      .prepare(
        `SELECT b.id, b.check_in_at, b.check_out_at, b.status,
                COALESCE(t.full_name, c.full_name) AS label
           FROM bookings b
           JOIN customers c ON c.id = b.customer_id
           LEFT JOIN tenants t ON t.id = b.tenant_id
          WHERE b.room_id = ?
            AND b.status IN ('paid', 'checked_in')
            AND b.check_in_at < ?
            AND b.check_out_at > ?
          ORDER BY b.check_in_at ASC`
      )
      .all(rid, toMs, fromMs)
      .map((row) => ({
        start: Math.floor(Number(row.check_in_at) / 1000),
        end: Math.floor(Number(row.check_out_at) / 1000),
        source: 'booking',
        label: row.label || 'Booking',
        ref_id: row.id,
        status: row.status,
      }));

    return [...rentals, ...bookings].sort((a, b) => a.start - b.start || a.end - b.end);
  }

  /**
   * Rooms free for [checkInAt, checkOutAt) at a property.
   * Blocks: overlapping bookings that already have transfer proof and a QR
   * (paid / checked_in) and active rentals. pending_payment does not hold a room.
   * @param {{ propertyId: number, checkInAt: number, checkOutAt: number, roomType?: string }}
   */
  listAvailableRooms({ propertyId, checkInAt, checkOutAt, roomType } = {}) {
    const pid = Number(propertyId);
    const start = Number(checkInAt);
    const end = Number(checkOutAt);
    if (!Number.isFinite(pid) || !Number.isFinite(start) || !Number.isFinite(end)) {
      throw Object.assign(new Error('propertyId, checkInAt, checkOutAt wajib'), {
        status: 400,
      });
    }
    if (end <= start) {
      throw Object.assign(new Error('Tanggal check-out harus setelah check-in'), {
        status: 400,
      });
    }
    const startSec = Math.floor(start / 1000);
    const endSec = Math.floor(end / 1000);

    const params = [pid, pid, end, start, endSec, startSec];
    let typeClause = '';
    if (roomType) {
      typeClause = ' AND r.room_type = ?';
      params.push(String(roomType));
    }

    return this.db
      .prepare(
        `SELECT r.*
         FROM rooms r
         WHERE r.property_id = ?
           AND r.price_daily IS NOT NULL
           AND r.price_daily > 0
           AND COALESCE(r.bookable, 1) = 1
           AND r.id NOT IN (
             SELECT b.room_id FROM bookings b
              WHERE b.property_id = ?
                AND b.room_id IS NOT NULL
                AND b.status IN ('paid', 'checked_in')
                AND b.check_in_at < ?
                AND b.check_out_at > ?
           )
           AND r.id NOT IN (
             SELECT rt.room_id FROM rentals rt
              WHERE rt.status = 'active'
                AND rt.start_at < ?
                AND rt.end_at > ?
           )
           ${typeClause}
         ORDER BY r.number COLLATE NOCASE`
      )
      .all(...params);
  }

  /**
   * Guest picks a room TYPE (not a specific number).
   * Capacity = free rooms of that type minus unassigned bookings of the type.
   */
  listAvailableRoomTypes({ propertyId, checkInAt, checkOutAt }) {
    const pid = Number(propertyId);
    const start = Number(checkInAt);
    const end = Number(checkOutAt);
    if (!Number.isFinite(pid) || !Number.isFinite(start) || !Number.isFinite(end)) {
      throw Object.assign(new Error('propertyId, checkInAt, checkOutAt wajib'), {
        status: 400,
      });
    }
    if (end <= start) {
      throw Object.assign(new Error('Tanggal check-out harus setelah check-in'), {
        status: 400,
      });
    }

    const priced = this.db
      .prepare(
        `SELECT room_type AS type, price_daily, COALESCE(discount_percent, 0) AS discount_percent,
                COALESCE(bookable, 1) AS bookable
         FROM rooms
         WHERE property_id = ?
           AND room_type IS NOT NULL
           AND TRIM(room_type) != ''
           AND price_daily IS NOT NULL
           AND price_daily > 0`
      )
      .all(pid);
    // Harga tipe = kamar aktif dengan harga setelah diskon termurah.
    // Kamar maintenance tetap dihitung supaya tipe tidak hilang dari katalog.
    const byType = new Map();
    for (const row of priced) {
      const percent = Number(row.discount_percent) || 0;
      const effective = discountedPrice(row.price_daily, percent);
      const off = Number(row.bookable) === 0;
      const cur = byType.get(row.type);
      if (!cur) {
        byType.set(row.type, {
          type: row.type,
          price_daily: off ? null : effective,
          price_normal: off ? null : Number(row.price_daily),
          discount_percent: off ? 0 : percent,
          fallback_price_daily: effective,
          fallback_price_normal: Number(row.price_daily),
          fallback_discount: percent,
          total_units: 1,
          maintenance: off ? 1 : 0,
        });
        continue;
      }
      cur.total_units += 1;
      if (off) cur.maintenance += 1;
      if (!off && (cur.price_daily == null || effective < cur.price_daily)) {
        cur.price_daily = effective;
        cur.price_normal = Number(row.price_daily);
        cur.discount_percent = percent;
      }
      if (effective < cur.fallback_price_daily) {
        cur.fallback_price_daily = effective;
        cur.fallback_price_normal = Number(row.price_daily);
        cur.fallback_discount = percent;
      }
    }
    const types = [...byType.values()].sort(
      (a, b) => a.price_daily - b.price_daily || String(a.type).localeCompare(String(b.type))
    );

    const freeByType = new Map();
    for (const room of this.listAvailableRooms({ propertyId: pid, checkInAt: start, checkOutAt: end })) {
      if (!room.room_type) continue;
      freeByType.set(room.room_type, (freeByType.get(room.room_type) || 0) + 1);
    }

    const held = this.db
      .prepare(
        `SELECT room_type AS type, COUNT(*) AS held
         FROM bookings
         WHERE property_id = ?
           AND room_id IS NULL
           AND room_type IS NOT NULL
           AND status IN ('paid', 'checked_in')
           AND check_in_at < ?
           AND check_out_at > ?
         GROUP BY room_type`
      )
      .all(pid, end, start);
    const heldByType = new Map(held.map((h) => [h.type, Number(h.held) || 0]));

    return types
      .map((t) => {
        const free = freeByType.get(t.type) || 0;
        const reserved = heldByType.get(t.type) || 0;
        const available = Math.max(0, free - reserved);
        const maintenance = Number(t.maintenance) || 0;
        const totalUnits = Number(t.total_units) || 0;
        const status = available > 0
          ? 'available'
          : maintenance > 0 && maintenance === totalUnits
            ? 'maintenance'
            : 'booked';
        const pricedOff = t.price_daily == null;
        return {
          type: t.type,
          name: roomTypeLabel(t.type),
          price_daily: pricedOff ? Number(t.fallback_price_daily) || 0 : Number(t.price_daily) || 0,
          price_normal: pricedOff ? Number(t.fallback_price_normal) || 0 : Number(t.price_normal) || 0,
          discount_percent: pricedOff ? Number(t.fallback_discount) || 0 : Number(t.discount_percent) || 0,
          total_units: totalUnits,
          maintenance,
          available,
          status,
        };
      })
      .sort(
        (a, b) =>
          (a.available > 0 ? 0 : 1) - (b.available > 0 ? 0 : 1) ||
          a.price_daily - b.price_daily ||
          String(a.type).localeCompare(String(b.type))
      );
  }

  createBooking({
    propertyId,
    customerId,
    tenantId,
    guestId,
    roomId,
    roomType,
    checkInAt,
    checkOutAt,
    nights,
    amount,
    qrToken,
    notes,
  }) {
    const ownerId = Number(
      customerId != null ? customerId : tenantId != null ? tenantId : guestId
    );
    if (!Number.isFinite(ownerId)) {
      throw new Error('customerId wajib');
    }
    const now = Date.now();
    const info = this.db
      .prepare(
        `INSERT INTO bookings
           (property_id, customer_id, tenant_id, room_id, room_type,
            check_in_at, check_out_at, nights, amount, status, qr_token, notes, created_at)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'pending_payment', ?, ?, ?)`
      )
      .run(
        Number(propertyId),
        ownerId,
        roomId != null ? Number(roomId) : null,
        roomType ? String(roomType).trim() : null,
        Number(checkInAt),
        Number(checkOutAt),
        Number(nights),
        Number(amount),
        String(qrToken),
        notes || null,
        now
      );
    return this.getBooking(info.lastInsertRowid);
  }

  updateBooking(id, patch = {}) {
    const row = this.getBooking(id);
    if (!row) return null;
    const next = {
      room_id: patch.roomId !== undefined ? patch.roomId : row.room_id,
      room_type:
        patch.roomType !== undefined ? patch.roomType : row.room_type,
      tenant_id:
        patch.tenantId !== undefined ? patch.tenantId : row.tenant_id,
      status: patch.status !== undefined ? String(patch.status) : row.status,
      pin: patch.pin !== undefined ? patch.pin : row.pin,
      pin_password_id:
        patch.pinPasswordId !== undefined
          ? patch.pinPasswordId
          : row.pin_password_id,
      pin_device_id:
        patch.pinDeviceId !== undefined ? patch.pinDeviceId : row.pin_device_id,
      paid_at: patch.paidAt !== undefined ? patch.paidAt : row.paid_at,
      checked_in_at:
        patch.checkedInAt !== undefined ? patch.checkedInAt : row.checked_in_at,
      checked_out_at:
        patch.checkedOutAt !== undefined
          ? patch.checkedOutAt
          : row.checked_out_at,
      notes: patch.notes !== undefined ? patch.notes : row.notes,
      payment_proof_path:
        patch.paymentProofPath !== undefined
          ? patch.paymentProofPath
          : row.payment_proof_path,
      payment_proof_at:
        patch.paymentProofAt !== undefined
          ? patch.paymentProofAt
          : row.payment_proof_at,
      payment_proof_note:
        patch.paymentProofNote !== undefined
          ? patch.paymentProofNote
          : row.payment_proof_note,
      qr_email_sent_at:
        patch.qrEmailSentAt !== undefined
          ? patch.qrEmailSentAt
          : row.qr_email_sent_at,
      cancelled_by:
        patch.cancelledBy !== undefined ? patch.cancelledBy : row.cancelled_by,
      cancelled_at:
        patch.cancelledAt !== undefined ? patch.cancelledAt : row.cancelled_at,
    };
    this.db
      .prepare(
        `UPDATE bookings SET
           room_id = ?, room_type = ?, tenant_id = ?, status = ?, pin = ?,
           pin_password_id = ?, pin_device_id = ?, paid_at = ?, checked_in_at = ?,
           checked_out_at = ?, notes = ?,
           payment_proof_path = ?, payment_proof_at = ?, payment_proof_note = ?,
           qr_email_sent_at = ?, cancelled_by = ?, cancelled_at = ?
         WHERE id = ?`
      )
      .run(
        next.room_id,
        next.room_type,
        next.tenant_id != null ? Number(next.tenant_id) : null,
        next.status,
        next.pin,
        next.pin_password_id,
        next.pin_device_id,
        next.paid_at,
        next.checked_in_at,
        next.checked_out_at,
        next.notes,
        next.payment_proof_path,
        next.payment_proof_at,
        next.payment_proof_note,
        next.qr_email_sent_at,
        next.cancelled_by,
        next.cancelled_at,
        Number(id)
      );
    return this.getBooking(id);
  }

  /**
   * Batalkan booking marketplace. `by` = 'customer' | 'admin'.
   * Customer & admin boleh batalkan sebelum check-in (pending / paid).
   * Setelah checked_in hanya admin yang bisa lewat path lain (umumnya check-out).
   */
  cancelBooking(id, { by } = {}) {
    const booking = this.getBooking(id);
    if (!booking) {
      throw Object.assign(new Error('Booking tidak ditemukan'), { status: 404 });
    }
    if (booking.status === 'cancelled') return booking;
    const actor = by === 'admin' ? 'admin' : 'customer';
    const cancellable = new Set([
      'pending_payment',
      'awaiting_confirmation',
      'paid',
    ]);
    if (!cancellable.has(booking.status)) {
      throw Object.assign(
        new Error(
          'Booking yang sudah check-in / check-out tidak bisa dibatalkan dari sini'
        ),
        { status: 400, code: 'booking_not_cancellable' }
      );
    }
    return this.updateBooking(id, {
      status: 'cancelled',
      cancelledBy: actor,
      cancelledAt: Date.now(),
    });
  }

  assignBookingRoom(bookingId, roomId) {
    const booking = this.getBooking(bookingId);
    if (!booking) {
      throw Object.assign(new Error('Booking tidak ditemukan'), { status: 404 });
    }
    if (['checked_out', 'cancelled'].includes(booking.status)) {
      throw Object.assign(new Error('Booking ini tidak bisa di-assign kamar'), {
        status: 400,
      });
    }
    const room = this.getRoom(Number(roomId));
    if (!room || Number(room.property_id) !== Number(booking.property_id)) {
      throw Object.assign(new Error('Kamar tidak valid untuk properti ini'), {
        status: 400,
      });
    }
    const expectedType = booking.room_type || room.room_type;
    if (booking.room_type && room.room_type && booking.room_type !== room.room_type) {
      throw Object.assign(
        new Error(
          `Kamar ${room.number} tipe ${roomTypeLabel(room.room_type)}, booking minta ${roomTypeLabel(booking.room_type)}`
        ),
        { status: 400 }
      );
    }
    const available = this.listAvailableRooms({
      propertyId: booking.property_id,
      checkInAt: booking.check_in_at,
      checkOutAt: booking.check_out_at,
      roomType: booking.room_type || undefined,
    });
    const free =
      available.find((r) => r.id === Number(roomId)) ||
      (Number(booking.room_id) === Number(roomId) ? room : null);
    if (!free) {
      throw Object.assign(new Error('Kamar tidak tersedia untuk tanggal booking'), {
        status: 409,
      });
    }
    return this.updateBooking(booking.id, {
      roomId: Number(roomId),
      roomType: expectedType || room.room_type || null,
    });
  }

  /**
   * Syarat pindah kamar setelah check-in. Tidak mengubah data.
   * Kamar tujuan harus sejenis, kosong pada tanggal booking, dan bukan kamar sekarang.
   */
  prepareBookingRoomMove(bookingId, roomId) {
    const booking = this.getBooking(bookingId);
    if (!booking) {
      throw Object.assign(new Error('Booking tidak ditemukan'), { status: 404 });
    }
    if (booking.status !== 'checked_in') {
      throw Object.assign(
        new Error('Pindah kamar hanya untuk tamu yang sudah check-in'),
        { status: 400, code: 'not_checked_in' }
      );
    }
    const targetId = Number(roomId);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      throw Object.assign(new Error('Pilih kamar tujuan'), { status: 400 });
    }
    if (Number(booking.room_id) === targetId) {
      throw Object.assign(new Error('Tamu sudah berada di kamar ini'), {
        status: 400,
        code: 'same_room',
      });
    }
    const room = this.getRoom(targetId);
    if (!room || Number(room.property_id) !== Number(booking.property_id)) {
      throw Object.assign(new Error('Kamar tidak valid untuk properti ini'), {
        status: 400,
      });
    }
    if (booking.room_type && room.room_type && booking.room_type !== room.room_type) {
      throw Object.assign(
        new Error(
          `Kamar ${room.number} tipe ${roomTypeLabel(room.room_type)}, booking minta ${roomTypeLabel(booking.room_type)}`
        ),
        { status: 400, code: 'room_type_mismatch' }
      );
    }
    const available = this.listAvailableRooms({
      propertyId: booking.property_id,
      checkInAt: booking.check_in_at,
      checkOutAt: booking.check_out_at,
      roomType: booking.room_type || undefined,
    });
    if (!available.some((r) => r.id === targetId)) {
      throw Object.assign(new Error('Kamar tidak tersedia untuk tanggal booking'), {
        status: 409,
        code: 'room_unavailable',
      });
    }
    return { booking, room };
  }

  findActiveRentalForBooking(booking) {
    if (!booking) return null;
    const noteTag = `Booking Luckey #${booking.id}`;
    const startSec = Math.floor(Number(booking.check_in_at) / 1000);
    const endSec = Math.floor(Number(booking.check_out_at) / 1000);
    const row = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE status = 'active'
            AND (
              notes = ?
              OR notes LIKE ?
              OR (
                tenant_id = ?
                AND room_id = ?
                AND start_at = ?
                AND end_at = ?
              )
            )
          ORDER BY CASE WHEN notes = ? THEN 0 ELSE 1 END, id DESC
          LIMIT 1`
      )
      .get(
        noteTag,
        `${noteTag} %`,
        booking.tenant_id,
        booking.room_id,
        startSec,
        endSec,
        noteTag
      );
    return row ? this.getRental(row.id) : null;
  }

  /**
   * Pindahkan booking checked-in dan sewa aktifnya ke kamar baru.
   * Dipanggil setelah PIN baru berhasil ditulis ke lock tujuan.
   */
  relocateCheckedInBooking(bookingId, { roomId, pin, pinPasswordId, pinDeviceId } = {}) {
    const { booking, room } = this.prepareBookingRoomMove(bookingId, roomId);
    const previousRoomId = booking.room_id;
    const previousRoomNumber = booking.room_number;
    const rental = this.findActiveRentalForBooking(booking);
    const occupant = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE room_id = ?
            AND status = 'active'
            AND end_at >= strftime('%s','now')
          LIMIT 1`
      )
      .get(room.id);
    if (occupant && (!rental || Number(occupant.id) !== Number(rental.id))) {
      throw Object.assign(new Error('Kamar tujuan masih punya sewa aktif'), {
        status: 409,
        code: 'room_unavailable',
      });
    }

    const tx = this.db.transaction(() => {
      this.updateBooking(booking.id, {
        roomId: room.id,
        roomType: booking.room_type || room.room_type || null,
        pin: pin || null,
        pinPasswordId: pinPasswordId || null,
        pinDeviceId: pinDeviceId || null,
      });
      if (rental) {
        this.db
          .prepare('UPDATE rentals SET room_id = ? WHERE id = ?')
          .run(room.id, rental.id);
        this.updateRentalPin(rental.id, {
          pin: pin || null,
          passwordId: pinPasswordId || null,
          deviceId: pinDeviceId || null,
        });
      }
    });
    tx();

    let nextRental = rental ? this.getRental(rental.id) : null;
    if (!nextRental) {
      nextRental = this.ensureRentalFromBooking(booking.id);
    }
    return {
      booking: this.getBooking(booking.id),
      rental: nextRental,
      previousRoomId,
      previousRoomNumber,
    };
  }

  submitBookingPaymentProof(bookingId, { path: proofPath, note } = {}) {
    if (!proofPath) throw new Error('File bukti transfer wajib');
    const booking = this.getBooking(bookingId);
    if (!booking) return null;
    if (booking.status === 'paid' || booking.status === 'checked_in') {
      // Update bukti saja jika sudah lunas
      return this.updateBooking(bookingId, {
        paymentProofPath: String(proofPath),
        paymentProofAt: Date.now(),
        paymentProofNote: note != null ? String(note).slice(0, 500) : null,
      });
    }
    if (booking.status !== 'pending_payment' && booking.status !== 'awaiting_confirmation') {
      const e = new Error('Booking ini tidak menunggu pembayaran');
      e.status = 400;
      throw e;
    }
    // Simpan bukti → langsung lunas; QR dikirim oleh caller.
    // Verifikasi identitas tamu dilakukan di reception saat check-in.
    this.updateBooking(bookingId, {
      paymentProofPath: String(proofPath),
      paymentProofAt: Date.now(),
      paymentProofNote: note != null ? String(note).slice(0, 500) : null,
    });
    return this.markBookingPaid(bookingId);
  }

  rejectBookingPaymentProof(bookingId, { reason } = {}) {
    const booking = this.getBooking(bookingId);
    if (!booking) return null;
    if (booking.status !== 'awaiting_confirmation') {
      const e = new Error('Booking tidak menunggu konfirmasi');
      e.status = 400;
      throw e;
    }
    return this.updateBooking(bookingId, {
      status: 'pending_payment',
      paymentProofPath: null,
      paymentProofAt: null,
      paymentProofNote: reason
        ? String(reason).slice(0, 500)
        : 'Bukti ditolak. Upload ulang bukti transfer yang benar.',
    });
  }

  /**
   * Kuota tipe hanya berkurang saat bukti transfer diterima dan QR terbit
   * (status paid). Dua upload bersamaan: yang kedua ditolak kalau slot sudah habis.
   */
  _assertTypeOpenForPaidBooking(booking) {
    if (!booking.room_type) return;
    const types = this.listAvailableRoomTypes({
      propertyId: booking.property_id,
      checkInAt: booking.check_in_at,
      checkOutAt: booking.check_out_at,
    });
    const tipe = types.find((t) => t.type === booking.room_type);
    if (tipe && tipe.available < 1) {
      const e = new Error(
        'Tipe kamar ini sudah penuh untuk tanggal tersebut. Bukti transfer tidak diproses.'
      );
      e.status = 409;
      e.code = 'room_type_full';
      throw e;
    }
  }

  markBookingPaid(bookingId, { paidAt } = {}) {
    const booking = this.getBooking(bookingId);
    if (!booking) return null;
    if (booking.status !== 'paid' && booking.status !== 'checked_in') {
      this._assertTypeOpenForPaidBooking(booking);
    }
    const property = this.getProperty(booking.property_id);
    const tenant = this.ensureTenantFromCustomer(booking.customer_id, {
      operatorId: property && property.operator_id,
    });
    return this.updateBooking(bookingId, {
      status: 'paid',
      paidAt: paidAt != null ? Number(paidAt) : Date.now(),
      tenantId: tenant.id,
    });
  }

  /**
   * Booking Luckey yang sudah check-in → sewa aktif di Manajemen Sewa.
   * Timestamps booking (ms) dikonversi ke unix detik (skema rentals).
   */
  ensureRentalFromBooking(bookingId) {
    const booking = this.getBooking(bookingId);
    if (!booking) return null;
    if (!booking.tenant_id || !booking.room_id) {
      throw new Error('Booking belum punya penyewa/kamar');
    }
    const property = this.getProperty(booking.property_id);
    if (property?.operator_id) {
      this.ensureTenantFromCustomer(booking.customer_id, {
        operatorId: property.operator_id,
      });
    }

    const startSec = Math.floor(Number(booking.check_in_at) / 1000);
    const endSec = Math.floor(Number(booking.check_out_at) / 1000);

    const existing = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE tenant_id = ?
            AND room_id = ?
            AND status = 'active'
            AND start_at = ?
            AND end_at = ?
          LIMIT 1`
      )
      .get(booking.tenant_id, booking.room_id, startSec, endSec);
    if (existing) {
      if (booking.pin) {
        this.updateRentalPin(existing.id, {
          pin: booking.pin,
          passwordId: booking.pin_password_id,
          deviceId: booking.pin_device_id,
        });
      }
      this.ensureBookingPaymentOnRental(existing.id, booking);
      return this.getRental(existing.id);
    }

    // Satu kamar tetap satu sewa. Tamu yang check-in beberapa kamar
    // (beberapa booking) boleh punya sewa aktif terpisah per kamar.
    const activeOnRoom = this.db
      .prepare(
        `SELECT id FROM rentals
          WHERE room_id = ?
            AND status = 'active'
            AND end_at >= strftime('%s','now')
          ORDER BY end_at DESC
          LIMIT 1`
      )
      .get(booking.room_id);
    if (activeOnRoom) {
      const active = this.getRental(activeOnRoom.id);
      if (Number(active.tenant_id) !== Number(booking.tenant_id)) {
        throw new Error(
          `Kamar masih disewa penyewa lain (sewa #${active.id}).`
        );
      }
      if (booking.pin) {
        this.updateRentalPin(active.id, {
          pin: booking.pin,
          passwordId: booking.pin_password_id,
          deviceId: booking.pin_device_id,
        });
      }
      this.ensureBookingPaymentOnRental(active.id, booking);
      return this.getRental(active.id);
    }

    const rental = this.createRental({
      tenantId: booking.tenant_id,
      roomId: booking.room_id,
      startAt: startSec,
      endAt: endSec,
      notes: `Booking Luckey #${booking.id}`,
      billingScheme: 'daily',
      allowMultipleRooms: true,
      allowUnbookable: true,
    });
    if (booking.pin) {
      this.updateRentalPin(rental.id, {
        pin: booking.pin,
        passwordId: booking.pin_password_id,
        deviceId: booking.pin_device_id,
      });
    }
    this.ensureBookingPaymentOnRental(rental.id, booking);
    return this.getRental(rental.id);
  }

  /**
   * Booking Luckey yang sudah dibayar → catat payments di sewa,
   * supaya Manajemen Sewa tidak muncul "Belum lunas".
   */
  ensureBookingPaymentOnRental(rentalId, booking) {
    const rid = Number(rentalId);
    if (!Number.isFinite(rid) || !booking) return null;
    const amount = Number(booking.amount) || 0;
    if (amount <= 0) return null;

    const noteTag = `Booking Luckey #${booking.id}`;
    const existing = this.db
      .prepare(
        `SELECT id FROM payments
          WHERE rental_id = ?
            AND (notes = ? OR notes LIKE ?)
          LIMIT 1`
      )
      .get(rid, noteTag, `%${noteTag}%`);
    if (existing) return this.getPayment(existing.id);

    const paidAtMs = Number(booking.paid_at) || Date.now();
    const paidAtSec = Math.floor(paidAtMs / 1000);
    return this.createPayment({
      rentalId: rid,
      amount,
      paidAt: paidAtSec,
      method: 'booking',
      notes: noteTag,
    });
  }

  createBookingPaymentIntent({
    orderId,
    bookingId,
    amount,
    transactionId,
    qrUrl,
    status,
    rawResponse,
  }) {
    if (!orderId) throw new Error('orderId wajib');
    if (!bookingId) throw new Error('bookingId wajib');
    const amt = normalizePrice(amount);
    if (amt == null || amt <= 0) {
      throw new Error('Nominal intent harus angka > 0');
    }
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO booking_payment_intents
           (order_id, booking_id, amount, transaction_id, qr_url, status,
            raw_response, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        String(orderId),
        Number(bookingId),
        amt,
        transactionId ? String(transactionId) : null,
        qrUrl ? String(qrUrl) : null,
        status ? String(status) : 'pending',
        rawResponse != null ? JSON.stringify(rawResponse) : null,
        now,
        now
      );
    return this.getBookingPaymentIntentByOrderId(orderId);
  }

  getBookingPaymentIntentByOrderId(orderId) {
    return this.db
      .prepare('SELECT * FROM booking_payment_intents WHERE order_id = ?')
      .get(String(orderId));
  }

  findPendingBookingPaymentIntent({ bookingId, amount }) {
    const amt = normalizePrice(amount);
    const cutoff = Date.now() - 14 * 60 * 1000;
    return this.db
      .prepare(
        `SELECT * FROM booking_payment_intents
          WHERE booking_id = ?
            AND amount = ?
            AND status = 'pending'
            AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT 1`
      )
      .get(Number(bookingId), amt, cutoff);
  }

  updateBookingPaymentIntent(orderId, patch = {}) {
    const row = this.getBookingPaymentIntentByOrderId(orderId);
    if (!row) return null;
    const next = {
      transaction_id:
        patch.transactionId !== undefined
          ? patch.transactionId
          : row.transaction_id,
      qr_url: patch.qrUrl !== undefined ? patch.qrUrl : row.qr_url,
      status: patch.status !== undefined ? String(patch.status) : row.status,
      raw_response:
        patch.rawResponse !== undefined
          ? patch.rawResponse == null
            ? null
            : JSON.stringify(patch.rawResponse)
          : row.raw_response,
    };
    this.db
      .prepare(
        `UPDATE booking_payment_intents
            SET transaction_id = ?, qr_url = ?, status = ?, raw_response = ?,
                updated_at = ?
          WHERE order_id = ?`
      )
      .run(
        next.transaction_id,
        next.qr_url,
        next.status,
        next.raw_response,
        Date.now(),
        String(orderId)
      );
    return this.getBookingPaymentIntentByOrderId(orderId);
  }
}

/**
 * Normalize a price input to a non-negative integer (Rupiah, no decimals)
 * or null. Accepts numbers and numeric strings; treats empty/undefined as
 * null so the caller can clear the field by passing `''`.
 */
/** 1 = bisa dipesan customer, 0 = nonaktif (maintenance). */
function normalizeBookableFlag(v) {
  if (v === false || v === 0 || v === '0') return 0;
  return 1;
}

function normalizePrice(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^\d.-]/g, ''));
  if (!Number.isFinite(n)) return null;
  if (n < 0) return null;
  return Math.round(n);
}

/** Diskon persen bulat 0–99; null = tanpa diskon. 100% sengaja ditolak (kamar gratis). */
function normalizeDiscountPercent(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > 99) {
    throw Object.assign(new Error('Diskon harus angka bulat 0–99 (%)'), { status: 400 });
  }
  return n;
}

function assertDiscountNeedsPrice(priceDaily, discountPercent) {
  if (discountPercent && priceDaily == null) {
    throw Object.assign(new Error('Isi harga harian sebelum memberi diskon'), { status: 400 });
  }
}

function discountedPrice(priceDaily, discountPercent) {
  const price = Number(priceDaily) || 0;
  const pct = Number(discountPercent) || 0;
  return Math.round((price * (100 - pct)) / 100);
}

function roomTypeLabel(type) {
  const key = String(type || '').trim().toLowerCase();
  const map = {
    family: 'Family Room',
    deluxe: 'Deluxe Room',
    superior: 'Superior Room',
    single: 'Single Room',
    standard: 'Standar Room',
    double_bed: 'Double bed',
    double: 'Double bed',
    suite: 'Suite',
  };
  if (map[key]) return map[key];
  if (!key) return 'Kamar';
  return key.charAt(0).toUpperCase() + key.slice(1);
}

function normalizeSlug(slug) {
  if (slug === null || slug === undefined || slug === '') return null;
  const s = String(slug)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || null;
}

function normalizeEmail(email) {
  if (!email) return null;
  const s = String(email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return null;
  return s;
}

module.exports = { Store, normalizeSlug, normalizeEmail, parseDateOnly, roomTypeLabel };

/** Parse YYYY-MM-DD → UTC midnight ms (stable day key). */
function parseDateOnly(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== mo ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return ms;
}
