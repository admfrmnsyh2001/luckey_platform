'use strict';

/**
 * Platform credentials manager.
 *
 * Sumber kredensial (urutan prioritas):
 *   1. SQLite `app_settings` table — diisi via menu Pengaturan
 *   2. Environment variables — fallback supaya deploy lama tetap jalan
 *
 * Setiap perubahan via UI hanya menulis ke DB. Env vars tidak pernah
 * di-overwrite. Kalau operator ingin "reset" ke nilai env, cukup hapus
 * row di app_settings (atau kirim PUT dengan field kosong "").
 */

// Definisi schema kredensial per platform. `secret: true` artinya field
// akan di-mask saat dikirim ke frontend (frontend cuma melihat preview
// 4 karakter terakhir + flag `has_value`).
const PLATFORMS = {
  tuya: {
    label: 'Tuya Cloud',
    docs_url: 'https://iot.tuya.com',
    notes: [
      'Buat Cloud Project di iot.tuya.com lalu copy Access ID & Access Secret.',
      'Pilih Base URL sesuai region data center: SG (Singapore/ID), US, EU, IN, CN.',
    ],
    fields: [
      {
        key: 'base_url',
        label: 'Base URL',
        envVar: 'TUYA_BASE_URL',
        placeholder: 'https://openapi-sg.iotbing.com',
        help: 'SG: https://openapi-sg.iotbing.com · US: https://openapi.tuyaus.com · EU: https://openapi.tuyaeu.com · CN: https://openapi.tuyacn.com',
        secret: false,
        required: true,
      },
      {
        key: 'client_id',
        label: 'Access ID / Client ID',
        envVar: 'TUYA_CLIENT_ID',
        secret: false,
        required: true,
      },
      {
        key: 'client_secret',
        label: 'Access Secret / Client Secret',
        envVar: 'TUYA_CLIENT_SECRET',
        secret: true,
        required: true,
      },
    ],
  },
  ttlock: {
    label: 'TTLock Cloud (via gateway G2/G3)',
    docs_url: 'https://euopen.ttlock.com',
    notes: [
      'Path PIN: Server → TTLock Cloud → TTLock G2/G3 gateway resmi → BLE → Lock. Reliability tergantung gateway.',
      'Daftarkan aplikasi di developer portal (euopen.ttlock.com atau open.ttlock.com) untuk dapat Client ID & Client Secret.',
      'Username = email akun TTLock yang punya lock-nya. Password = password akun (plaintext — server yang akan MD5-hash sesuai spec TTLock).',
      'PENTING: Base URL adalah endpoint API (euapi.ttlock.com / api.ttlock.com), BUKAN halaman developer portal (open.ttlock.com / euopen.ttlock.com).',
    ],
    fields: [
      {
        key: 'base_url',
        label: 'Base URL (API server, BUKAN portal)',
        envVar: 'TTLOCK_BASE_URL',
        placeholder: 'https://euapi.ttlock.com',
        help: '✅ EU: https://euapi.ttlock.com · Global/CN: https://api.ttlock.com · ❌ JANGAN pakai open.ttlock.com / euopen.ttlock.com (itu halaman portal, bukan API).',
        secret: false,
        required: true,
      },
      {
        key: 'client_id',
        label: 'Client ID',
        envVar: 'TTLOCK_CLIENT_ID',
        secret: false,
        required: true,
      },
      {
        key: 'client_secret',
        label: 'Client Secret',
        envVar: 'TTLOCK_CLIENT_SECRET',
        secret: true,
        required: true,
      },
      {
        key: 'username',
        label: 'Username (email akun TTLock)',
        envVar: 'TTLOCK_USERNAME',
        secret: false,
        required: true,
      },
      {
        key: 'password',
        label: 'Password akun TTLock (plaintext)',
        envVar: 'TTLOCK_PASSWORD',
        help: 'Plain password — server otomatis MD5-hash saat kirim ke TTLock.',
        secret: true,
        required: true,
      },
    ],
  },
  mqtt: {
    label: 'Simplo Bridge — MQTT Broker',
    docs_url: 'https://www.hivemq.com/mqtt/',
    notes: [
      'Path PIN: Server → MQTT broker → ESP32-S3 di properti → BLE direct → Lock. Reliability ~99%, latency 1-2 detik.',
      'Pakai HiveMQ Cloud (free tier 100 koneksi cukup untuk multi-properti), Mosquitto self-host, atau broker lainnya yang support MQTT 3.1.1/5.',
      'Wajib pakai TLS (port 8883) supaya credentials tidak ke-sniff di internet.',
      'Setelah broker terisi, daftarkan lock dengan platform "Simplo Bridge" — bukan "TTLock Cloud". Lock harus sudah di-pair via ESP32 (lihat docs/ESP32_FIRMWARE.md).',
    ],
    fields: [
      {
        key: 'url',
        label: 'Broker URL (mqtts://host:port)',
        envVar: 'MQTT_BROKER_URL',
        placeholder: 'mqtts://abc123.s2.eu.hivemq.cloud:8883',
        secret: false,
        required: true,
      },
      {
        key: 'username',
        label: 'Username',
        envVar: 'MQTT_USERNAME',
        secret: false,
        required: true,
      },
      {
        key: 'password',
        label: 'Password',
        envVar: 'MQTT_PASSWORD',
        secret: true,
        required: true,
      },
      {
        key: 'client_id_prefix',
        label: 'Client ID Prefix',
        envVar: 'MQTT_CLIENT_ID_PREFIX',
        placeholder: 'luckey-server',
        secret: false,
        required: false,
      },
      {
        key: 'topic_prefix',
        label: 'Topic Prefix',
        envVar: 'MQTT_TOPIC_PREFIX',
        placeholder: 'luckey',
        secret: false,
        required: false,
      },
    ],
  },
  midtrans: {
    label: 'Midtrans (QRIS)',
    docs_url: 'https://docs.midtrans.com/',
    notes: [
      'Pakai Server Key dari Midtrans Dashboard → Settings → Access Keys.',
      'Sandbox dulu sampai merchant approved; ganti is_production=true setelah live.',
      'Webhook notification URL: POST /api/midtrans/notification (harus reachable dari internet).',
    ],
    fields: [
      {
        key: 'merchant_id',
        label: 'Merchant ID',
        envVar: 'MIDTRANS_MERCHANT_ID',
        placeholder: 'GXXXXXXXX',
        secret: false,
        required: false,
      },
      {
        key: 'client_key',
        label: 'Client Key',
        envVar: 'MIDTRANS_CLIENT_KEY',
        placeholder: 'Mid-client-…',
        secret: false,
        required: false,
      },
      {
        key: 'server_key',
        label: 'Server Key',
        envVar: 'MIDTRANS_SERVER_KEY',
        placeholder: 'Mid-server-…',
        secret: true,
        required: true,
      },
      {
        key: 'is_production',
        label: 'Production? (true / false)',
        envVar: 'MIDTRANS_IS_PRODUCTION',
        placeholder: 'false',
        help: 'false = sandbox (api.sandbox.midtrans.com), true = production',
        secret: false,
        required: false,
      },
    ],
  },
  bank_transfer: {
    label: 'Transfer Bank (M-STAY)',
    docs_url: '',
    notes: [
      'Pengganti sementara Midtrans QRIS di marketplace /book.',
      'Tamu melihat nomor rekening ini saat bayar booking.',
      'Setelah transfer masuk, konfirmasi di menu Booking (admin/workspace).',
      'Set enabled=false kalau Midtrans sudah live lagi.',
    ],
    fields: [
      {
        key: 'enabled',
        label: 'Aktif? (true / false)',
        envVar: 'PAYMENT_BANK_TRANSFER',
        placeholder: 'true',
        help: 'true = tampilkan rekening di /book (bukan QRIS Midtrans)',
        secret: false,
        required: false,
      },
      {
        key: 'bank_name',
        label: 'Nama Bank',
        envVar: 'MSTAY_BANK_NAME',
        placeholder: 'BCA',
        secret: false,
        required: true,
      },
      {
        key: 'account_number',
        label: 'Nomor Rekening',
        envVar: 'MSTAY_BANK_ACCOUNT',
        placeholder: '1234567890',
        secret: false,
        required: true,
      },
      {
        key: 'account_holder',
        label: 'Atas Nama',
        envVar: 'MSTAY_BANK_HOLDER',
        placeholder: 'M-STAY',
        secret: false,
        required: true,
      },
    ],
  },
  smtp: {
    label: 'Email (SMTP)',
    docs_url: 'https://nodemailer.com/smtp/',
    notes: [
      'Dipakai untuk verifikasi email akun Luckey, QR booking, dan PIN check-in.',
      'Tanpa SMTP, email hanya di-log di console server (mode development).',
      'Contoh: Gmail app password, Mailgun, SendGrid, atau SMTP hosting sendiri.',
    ],
    fields: [
      {
        key: 'host',
        label: 'SMTP Host',
        envVar: 'SMTP_HOST',
        placeholder: 'smtp.gmail.com',
        secret: false,
        required: true,
      },
      {
        key: 'port',
        label: 'SMTP Port',
        envVar: 'SMTP_PORT',
        placeholder: '587',
        help: '587 = STARTTLS (umum), 465 = SSL/TLS',
        secret: false,
        required: false,
      },
      {
        key: 'user',
        label: 'SMTP Username',
        envVar: 'SMTP_USER',
        placeholder: 'user@example.com',
        secret: false,
        required: false,
      },
      {
        key: 'pass',
        label: 'SMTP Password',
        envVar: 'SMTP_PASS',
        secret: true,
        required: false,
      },
      {
        key: 'from',
        label: 'Mail From',
        envVar: 'MAIL_FROM',
        placeholder: 'Luckey <noreply@example.com>',
        help: 'Nama & alamat pengirim yang muncul di inbox.',
        secret: false,
        required: true,
      },
      {
        key: 'public_base_url',
        label: 'Public Base URL',
        envVar: 'PUBLIC_BASE_URL',
        placeholder: 'https://luckey.example.com',
        help: 'WAJIB domain publik HTTPS, contoh https://svt.luckey.id — jangan pakai IP:port. Dipakai di link verifikasi email.',
        secret: false,
        required: false,
      },
    ],
  },
};

function listPlatforms() {
  return Object.keys(PLATFORMS);
}

function getPlatformSpec(platform) {
  const spec = PLATFORMS[platform];
  if (!spec) {
    const e = new Error(`Platform tidak dikenali: ${platform}`);
    e.status = 400;
    throw e;
  }
  return spec;
}

/**
 * Resolve effective credentials for a platform.
 * Returns `{ values, sources }`:
 *   - values: { base_url, client_id, ... }  — actual strings to use
 *   - sources: per field, "db" | "env" | "none"
 */
function loadCredentials(store, env, platform) {
  const spec = getPlatformSpec(platform);
  const dbBlob = store.getSettingsByPrefix(`${platform}.`);
  const dbValues = dbBlob.values || {};

  const values = {};
  const sources = {};
  for (const f of spec.fields) {
    const dbVal = dbValues[f.key];
    if (dbVal && String(dbVal).length > 0) {
      values[f.key] = dbVal;
      sources[f.key] = 'db';
    } else if (env && f.envVar && env[f.envVar]) {
      values[f.key] = String(env[f.envVar]);
      sources[f.key] = 'env';
    } else {
      values[f.key] = '';
      sources[f.key] = 'none';
    }
  }
  return { values, sources, db_updated_at: dbBlob.updated_at || null };
}

function mask(value) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 4) return '•'.repeat(s.length);
  return '•'.repeat(Math.min(s.length - 4, 12)) + s.slice(-4);
}

/**
 * Build the public view of credentials for the Pengaturan UI.
 * Secrets are NEVER returned in plaintext — only a masked preview +
 * `has_value` flag. Non-secret fields are returned as-is (operator
 * needs to see the actual base URL / client_id to confirm config).
 */
function buildPublicView(store, env, platform) {
  const spec = getPlatformSpec(platform);
  const { values, sources, db_updated_at } = loadCredentials(
    store,
    env,
    platform
  );
  const fields = spec.fields.map((f) => {
    const v = values[f.key] || '';
    return {
      key: f.key,
      label: f.label,
      placeholder: f.placeholder || '',
      help: f.help || '',
      secret: !!f.secret,
      required: !!f.required,
      env_var: f.envVar || null,
      source: sources[f.key],
      has_value: !!v,
      value: f.secret ? undefined : v,
      preview: f.secret ? mask(v) : undefined,
    };
  });
  const allRequiredSet = spec.fields
    .filter((f) => f.required)
    .every((f) => !!values[f.key]);
  return {
    platform,
    label: spec.label,
    docs_url: spec.docs_url || null,
    notes: spec.notes || [],
    fields,
    configured: allRequiredSet,
    db_updated_at,
  };
}

/**
 * Apply a partial credential update from the UI to SQLite.
 *
 * Convention:
 *   - Field omitted from `body`  → tidak diubah
 *   - Field === ""               → di-clear (di-delete dari DB; akan
 *                                  fallback ke env var kalau ada)
 *   - Field non-empty string      → di-upsert
 *
 * Returns the new public view.
 */
function saveCredentials(store, env, platform, body) {
  const spec = getPlatformSpec(platform);
  const allowedKeys = new Set(spec.fields.map((f) => f.key));
  const partial = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (!allowedKeys.has(k)) continue;
    if (v === undefined) continue;
    // Trim non-secret fields; preserve secret fields verbatim so leading
    // / trailing characters in passwords aren't silently dropped.
    const field = spec.fields.find((f) => f.key === k);
    if (v === null || v === '') {
      partial[k] = ''; // delete row → fallback ke env
    } else if (field && field.secret) {
      partial[k] = String(v);
    } else {
      partial[k] = String(v).trim();
    }
  }
  store.upsertSettings(`${platform}.`, partial);
  return buildPublicView(store, env, platform);
}

/**
 * Convert our settings storage keys (snake_case, matching the platform
 * spec) to the camelCase shape the client constructors / applyCredentials
 * methods expect. Anything not in the map is left as-is so future fields
 * can pass through without code changes here.
 */
function toClientShape(values) {
  const map = {
    base_url: 'baseUrl',
    client_id: 'clientId',
    client_secret: 'clientSecret',
    client_id_prefix: 'clientIdPrefix',
    topic_prefix: 'topicPrefix',
    server_key: 'serverKey',
    client_key: 'clientKey',
    merchant_id: 'merchantId',
    is_production: 'isProduction',
    public_base_url: 'publicBaseUrl',
  };
  const out = {};
  for (const [k, v] of Object.entries(values || {})) {
    out[map[k] || k] = v;
  }
  return out;
}

/**
 * Push the effective credentials into the live client instance so
 * subsequent requests use them without restarting the server.
 */
function applyToClient(store, env, platform, client) {
  if (!client || typeof client.applyCredentials !== 'function') return;
  const { values } = loadCredentials(store, env, platform);
  client.applyCredentials(toClientShape(values));
}

module.exports = {
  PLATFORMS,
  listPlatforms,
  getPlatformSpec,
  loadCredentials,
  buildPublicView,
  saveCredentials,
  applyToClient,
  toClientShape,
  mask,
};
