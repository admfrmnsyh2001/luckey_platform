'use strict';

const crypto = require('node:crypto');

/**
 * Access log helpers — catat & sinkronisasi pembukaan pintu
 * (smartlock kamar + reader gerbang) oleh penyewa / admin.
 */

/** TTLock cloud recordType yang dianggap unlock sukses / relevan. */
const TTLOCK_CLOUD_UNLOCK = new Set([
  1, // app
  4, // passcode
  7, // IC
  8, // fingerprint
  9, // wristband
  10, // mechanical key
  11, // bluetooth lock
  12, // gateway unlock
  46, // unlock key
  55, // wireless key fob
]);

/** Simplo BLE LogOperate unlock types. */
const BLE_UNLOCK = new Set([
  1, // mobile / bluetooth unlock
  4, // keyboard password unlock
  17, // IC unlock
  19, // bong
  20, // fingerprint
  27, // mechanical key
  28, // gateway unlock
  37, // remote control
  55, // wireless key fob
]);

/** Lock TZ: Simplo/TTLock wall clock is WIB (UTC+7). */
const LOCK_TZ_OFFSET_MIN = 7 * 60;

/** Satu sync BLE pada satu waktu — hindari bentrok klik Sinkron vs boot/interval. */
let _accessLogSyncHeld = false;
let _accessLogSyncTail = Promise.resolve();
/** Batas absolut: sync/clock-sync yang hang tidak boleh kunci reception selamanya. */
const ACCESS_LOG_LOCK_MAX_MS = 180_000;

/**
 * Jalankan pekerjaan sync secara eksklusif.
 * Background (skipIfBusy): lewati jika sudah ada sync jalan.
 * Manual: antre sampai giliran.
 * maxMs: lepas flag held supaya interval/check-in tidak macet selamanya
 * (operasi BLE di bawahnya tetap harus punya timeout sendiri).
 */
function withAccessLogSyncLock(fn, { skipIfBusy = false, maxMs = ACCESS_LOG_LOCK_MAX_MS } = {}) {
  if (_accessLogSyncHeld && skipIfBusy) {
    return Promise.resolve(null);
  }
  const run = async () => {
    _accessLogSyncHeld = true;
    let timer;
    try {
      if (!maxMs || maxMs <= 0) return await fn();
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const e = new Error(
              `Sync BLE melebihi ${Math.round(maxMs / 1000)}s — dibatalkan agar check-in tidak macet`
            );
            e.status = 504;
            e.code = 'access_log_sync_timeout';
            reject(e);
          }, maxMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      _accessLogSyncHeld = false;
    }
  };
  const p = _accessLogSyncTail.then(run, run);
  _accessLogSyncTail = p.then(
    () => undefined,
    () => undefined
  );
  return p;
}

function methodFromTtlockCloudType(recordType) {
  switch (Number(recordType)) {
    case 4:
    case 34:
      return 'pin';
    case 1:
    case 11:
      return 'app';
    case 3:
    case 12:
    case 28:
    case 37:
    case 46:
      return 'remote';
    case 7:
    case 35:
      return 'ic';
    case 8:
    case 33:
      return 'fingerprint';
    case 10:
    case 36:
      return 'key';
    case 9:
    case 55:
      return 'other';
    default:
      return 'unknown';
  }
}

function methodFromBleType(recordType) {
  switch (Number(recordType)) {
    case 4:
    case 34:
      return 'pin';
    case 1:
    case 26:
      return 'app';
    case 28:
    case 37:
      return 'remote';
    case 17:
    case 35:
      return 'ic';
    case 20:
    case 33:
      return 'fingerprint';
    case 27:
    case 36:
      return 'key';
    case 19:
    case 55:
      return 'other';
    default:
      return 'unknown';
  }
}

/**
 * operateDate lock "YYYYMMDDHHmmss" / "YYYYMMDDHHmm" sebagai WIB → unix sec.
 */
function parseBleOperateDate(s) {
  const raw = String(s || '').trim();
  if (!/^\d{12,14}$/.test(raw)) return null;
  const y = Number(raw.slice(0, 4));
  const mo = Number(raw.slice(4, 6));
  const d = Number(raw.slice(6, 8));
  const h = Number(raw.slice(8, 10));
  const mi = Number(raw.slice(10, 12));
  const se = raw.length >= 14 ? Number(raw.slice(12, 14)) : 0;
  if (![y, mo, d, h, mi, se].every((n) => Number.isFinite(n))) return null;
  const utcMs = Date.UTC(y, mo - 1, d, h, mi, se) - LOCK_TZ_OFFSET_MIN * 60 * 1000;
  if (!Number.isFinite(utcMs)) return null;
  return Math.floor(utcMs / 1000);
}

function msToSec(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  // Heuristic: values below year 2001 in ms are likely already seconds.
  if (n < 1e12) return Math.floor(n);
  return Math.floor(n / 1000);
}

/**
 * Catat remote unlock dari admin UI / API Luckey.
 */
function recordRemoteUnlock(store, deviceId, { success = true, notes } = {}) {
  const ctx = store.getDeviceAccessContext(deviceId) || {
    device_id: deviceId,
    device_name: deviceId,
    platform: null,
    target: 'unknown',
    property_id: null,
    property_name: null,
    room_id: null,
    room_number: null,
  };
  const occurredAt = Math.floor(Date.now() / 1000);
  const sourceUid = `remote:${deviceId}:${occurredAt}:${crypto.randomBytes(3).toString('hex')}`;
  return store.insertAccessLog({
    occurredAt,
    deviceId: ctx.device_id,
    deviceName: ctx.device_name,
    platform: ctx.platform,
    target: ctx.target,
    method: 'remote',
    actorType: 'admin',
    success,
    propertyId: ctx.property_id,
    roomId: ctx.room_id,
    rentalId: null,
    tenantId: null,
    source: 'luckey_remote',
    sourceUid,
    notes: notes || 'Remote unlock dari panel Luckey',
  });
}

function buildLogFromMatch(store, {
  deviceId,
  occurredAt,
  method,
  success,
  pin,
  source,
  sourceUid,
  notes,
  preferRemoteAsAdmin = false,
}) {
  const ctx = store.getDeviceAccessContext(deviceId) || {
    device_id: deviceId,
    device_name: deviceId,
    platform: null,
    target: 'unknown',
    property_id: null,
    room_id: null,
  };

  let actorType = 'unknown';
  let rentalId = null;
  let tenantId = null;
  let roomId = ctx.room_id;
  let propertyId = ctx.property_id;
  let target = ctx.target;
  let extraNotes = notes || null;

  if (method === 'pin' && pin) {
    const hit = store.findAccessByPin(deviceId, pin, { atSec: occurredAt });
    if (hit) {
      actorType = 'tenant';
      rentalId = hit.rental_id;
      tenantId = hit.tenant_id;
      roomId = hit.room_id || roomId;
      propertyId = hit.property_id || propertyId;
      if (hit.target === 'gate' || hit.target === 'room') target = hit.target;
      extraNotes =
        extraNotes || `PIN ${pin} · ${hit.tenant_name || 'penyewa'}`;
    } else {
      actorType = 'unknown';
      extraNotes = extraNotes || `PIN ${pin} · tidak cocok sewa terdaftar`;
    }
  } else if (preferRemoteAsAdmin || method === 'remote' || method === 'app') {
    actorType = 'admin';
  }

  return store.insertAccessLog({
    occurredAt,
    deviceId: ctx.device_id,
    deviceName: ctx.device_name,
    platform: ctx.platform,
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
    notes: extraNotes,
  });
}

/**
 * Import satu batch record TTLock cloud → access_logs.
 */
function importTtlockCloudRecords(store, deviceId, records, {
  skipAdminMethods = true,
} = {}) {
  let inserted = 0;
  let skipped = 0;
  for (const rec of records || []) {
    const recordType = Number(rec.recordType);
    if (!TTLOCK_CLOUD_UNLOCK.has(recordType)) {
      skipped += 1;
      continue;
    }
    const method = methodFromTtlockCloudType(recordType);
    if (skipAdminMethods && (method === 'remote' || method === 'app')) {
      skipped += 1;
      continue;
    }
    const success = rec.success == null ? true : Number(rec.success) !== 0;
    const occurredAt = msToSec(rec.lockDate || rec.serverDate);
    if (!occurredAt) {
      skipped += 1;
      continue;
    }
    const pin = rec.keyboardPwd != null ? String(rec.keyboardPwd) : null;
    const sourceUid = [
      'ttlock',
      deviceId,
      occurredAt,
      recordType,
      pin || rec.username || '',
    ].join(':');
    const row = buildLogFromMatch(store, {
      deviceId,
      occurredAt,
      method,
      success,
      pin: method === 'pin' ? pin : null,
      source: 'ttlock_cloud',
      sourceUid,
      notes: rec.username ? `Operator TTLock: ${rec.username}` : null,
      preferRemoteAsAdmin: method === 'remote' || method === 'app',
    });
    if (row && row._created) inserted += 1;
    else skipped += 1;
  }
  return { inserted, skipped };
}

/**
 * Estimasi skew jam RTC lock vs server.
 * Ambil operateDate pada recordNumber tertinggi; jika melenceng >12 jam,
 * geser semua log batch ini (jam lock sering tertinggal berhari-hari).
 */
function estimateBleClockSkewSec(logs) {
  let newest = null;
  for (const log of logs || []) {
    if (!log) continue;
    const n = Number(log.recordNumber);
    if (!Number.isFinite(n)) continue;
    if (!newest || n > Number(newest.recordNumber)) newest = log;
  }
  if (!newest) return 0;
  const lockSec = parseBleOperateDate(newest.operateDate);
  if (!lockSec) return 0;
  const skew = Math.floor(Date.now() / 1000) - lockSec;
  if (Math.abs(skew) < 12 * 3600) return 0;
  if (Math.abs(skew) > 800 * 86400) return 0;
  return skew;
}

/**
 * Baca hasil pengukuran skew RTC yang disimpan saat sync clock.
 *
 * Lebih akurat daripada estimateBleClockSkewSec() karena diukur langsung dari
 * RTC lock, bukan ditebak dari record terbaru — dan tahu batas record mana
 * yang ditulis sebelum kalibrasi.
 */
function readClockFix(store, deviceId) {
  let raw;
  try {
    raw = store.getSetting(`access_log.clock_fix.${deviceId}`);
  } catch (_) {
    return null;
  }
  if (!raw) return null;
  try {
    const fix = JSON.parse(raw);
    const skewSec = Number(fix.skew_sec);
    const lockSec = Number(fix.lock_sec);
    if (!Number.isFinite(skewSec) || !Number.isFinite(lockSec)) return null;
    if (Math.abs(skewSec) < 120) return null;
    return { skewSec, lockSec };
  } catch (_) {
    return null;
  }
}

/**
 * Import Simplo BLE operation logs (fokus open-by-PIN).
 */
function importBleRecords(store, deviceId, logs, { skipAdminMethods = true } = {}) {
  let inserted = 0;
  let skipped = 0;
  // Untuk lock yang RTC-nya sudah dikalibrasi lewat Luckey, timestamp lock
  // dipercaya apa adanya. estimateBleClockSkewSec() hanya tebakan (menganggap
  // record terbaru = sekarang) dan justru memalsukan waktu pada lock yang
  // lama tidak dipakai — jadi hanya dipakai untuk lock yang belum dikalibrasi.
  const calibrated = !!store.getSetting(`access_log.clock_synced_at.${deviceId}`);
  const clockFix = readClockFix(store, deviceId);
  const skewSec = calibrated ? 0 : estimateBleClockSkewSec(logs);
  if (clockFix) {
    console.log(
      `[access-log] clock fix device=${deviceId} ` +
        `${Math.round(clockFix.skewSec / 60)}m — koreksi record pra-kalibrasi`
    );
  } else if (skewSec) {
    console.log(
      `[access-log] clock skew device=${deviceId} ` +
        `${skewSec > 0 ? '+' : ''}${Math.round(skewSec / 3600)}h — koreksi operateDate`
    );
  }
  for (const log of logs || []) {
    if (!log) {
      skipped += 1;
      continue;
    }
    const recordType = Number(log.recordType);
    if (!BLE_UNLOCK.has(recordType)) {
      skipped += 1;
      continue;
    }
    const method = methodFromBleType(recordType);
    if (skipAdminMethods && (method === 'remote' || method === 'app')) {
      skipped += 1;
      continue;
    }
    // Hanya open sukses by PIN untuk Access Log (type 4); type lain dilewati
    // kecuali skipAdminMethods=false.
    if (skipAdminMethods && method !== 'pin') {
      skipped += 1;
      continue;
    }
    let occurredAt = parseBleOperateDate(log.operateDate);
    if (!occurredAt) {
      skipped += 1;
      continue;
    }
    if (skewSec) occurredAt += skewSec;
    // Record yang ditulis sebelum kalibrasi masih pakai jam lama. Batasnya
    // adalah bacaan RTC persis sebelum kalibrasi. (Kalau jam lock dulunya
    // maju, rentang lama & baru bisa tumpang tindih — kasus itu tidak bisa
    // dipisahkan dan sengaja tidak dikoreksi.)
    if (clockFix && clockFix.skewSec < 0 && occurredAt <= clockFix.lockSec) {
      occurredAt -= clockFix.skewSec;
    }
    const pin = log.password != null ? String(log.password).trim() : null;
    if (method === 'pin' && !pin) {
      skipped += 1;
      continue;
    }
    const recNo = Number(log.recordNumber);
    // Identity stabil by recordNumber — tidak berubah saat koreksi jam.
    const sourceUid = Number.isFinite(recNo)
      ? `simplo:${deviceId}:rn:${recNo}:${recordType}`
      : [
          'simplo',
          deviceId,
          occurredAt,
          recordType,
          pin || '',
        ].join(':');
    const row = buildLogFromMatch(store, {
      deviceId,
      occurredAt,
      method,
      success: true,
      pin: method === 'pin' ? pin : null,
      source: 'simplo_ble',
      sourceUid,
      notes: null,
      preferRemoteAsAdmin: method === 'remote' || method === 'app',
    });
    if (row && row._created) inserted += 1;
    else skipped += 1;
  }
  return {
    inserted,
    skipped,
    clock_skew_sec: clockFix ? clockFix.skewSec : skewSec,
  };
}

function isSyncableLock(store, lock) {
  if (!lock) return false;
  if (lock.platform === 'tuya') return false;
  if (lock.platform !== 'ttlock' && lock.platform !== 'ttlock-ble-mqtt') return false;
  if (lock.room_id) return true;
  return !!store.findGateReaderByDevice(lock.device_id);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${label || 'operasi'} timeout setelah ${ms}ms`);
      e.status = 504;
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Sinkronisasi access log dari satu perangkat via gateway/platform client.
 */
async function syncDeviceAccessLogs({
  store,
  gateway,
  deviceId,
  days = 14,
  manual = false,
}) {
  const lock = store.getSmartlock(deviceId);
  if (!lock) {
    const e = new Error(`Smartlock "${deviceId}" tidak ditemukan`);
    e.status = 404;
    throw e;
  }

  const platform = lock.platform;
  const startMs = Date.now() - Math.max(1, Number(days) || 14) * 86400000;

  if (platform === 'ttlock') {
    const { client } = gateway.clientForDevice(deviceId);
    if (!client || typeof client.listLockRecords !== 'function') {
      return {
        device_id: deviceId,
        platform,
        ok: false,
        error: 'TTLock client tidak support listLockRecords',
        inserted: 0,
        skipped: 0,
      };
    }
    const records = await client.listLockRecords(deviceId, {
      startDate: startMs,
      pageSize: 100,
      maxPages: 5,
    });
    const stats = importTtlockCloudRecords(store, deviceId, records);
    return { device_id: deviceId, platform, ok: true, ...stats, fetched: records.length };
  }

  if (platform === 'ttlock-ble-mqtt') {
    const { client } = gateway.clientForDevice(deviceId);
    if (!client || typeof client.getOperationLog !== 'function') {
      return {
        device_id: deviceId,
        platform,
        ok: false,
        error: 'Simplo Bridge belum support getOperationLog',
        inserted: 0,
        skipped: 0,
      };
    }
    // Skip cepat kalau gateway bind offline — jangan tahan BLE / bikin ESP makin flaky
    try {
      const bleRow = store.getTtlockBleLock && store.getTtlockBleLock(deviceId);
      const gwId = bleRow && bleRow.gateway_id;
      if (
        gwId &&
        client.transport &&
        typeof client.transport.getStatus === 'function'
      ) {
        const all = client.transport.getStatus();
        const gw = (all.gateways || []).find((g) => g.gateway_id === gwId);
        if (!gw || gw.status !== 'online') {
          return {
            device_id: deviceId,
            platform,
            ok: false,
            error: `Gateway "${gwId}" offline — sync ditunda`,
            inserted: 0,
            skipped: 0,
          };
        }
      }
    } catch (_) {
      /* lanjut coba sync */
    }
    // Alur: bangunkan lock (forceColdConnect = remote open) → tarik log → import PIN.
    // Calibrate + unread + backfill + deep history butuh budget lebih besar.
    const perDeviceMs = manual ? 150_000 : 80_000;
    console.log(
      `[access-log] wake+fetch PIN device=${deviceId}` +
        (lock.name ? ` (${lock.name})` : '')
    );
    // `timeoutMs` dihentikan dari dalam op supaya mutex BLE global ikut
    // dilepas saat budget habis. withTimeout() di luar tinggal jadi jaring
    // pengaman (Promise.race tidak membatalkan promise yang kalah), jadi
    // diberi margin agar penghentian kooperatif yang lebih dulu kena.
    const logs = await withTimeout(
      client.getOperationLog(deviceId, {
        maxPages: manual ? 8 : 5,
        backfill: manual ? 50 : 30,
        readTimeoutMs: 10_000,
        timeoutMs: perDeviceMs,
      }),
      perDeviceMs + 15_000,
      `wake+sync ${deviceId}`
    );
    const byType = {};
    let pinRaw = 0;
    let oldestRaw = null;
    let newestRaw = null;
    for (const l of logs || []) {
      const t = l && l.recordType;
      byType[t] = (byType[t] || 0) + 1;
      if (Number(t) === 4) pinRaw += 1;
      const d = l && l.operateDate;
      if (d) {
        if (!oldestRaw || d < oldestRaw) oldestRaw = d;
        if (!newestRaw || d > newestRaw) newestRaw = d;
      }
    }
    console.log(
      `[access-log] ble fetch device=${deviceId} raw=${(logs || []).length}` +
        ` pin=${pinRaw}` +
        (Object.keys(byType).length
          ? ` types=${JSON.stringify(byType)}`
          : '') +
        (newestRaw ? ` rawDate=${oldestRaw}..${newestRaw}` : '')
    );
    // Hanya open-by-PIN (dan metode non-admin lain); skip remote/app admin.
    const stats = importBleRecords(store, deviceId, logs || [], {
      skipAdminMethods: true,
    });
    console.log(
      `[access-log] imported device=${deviceId} +${stats.inserted}` +
        ` skip=${stats.skipped} pin_raw=${pinRaw}`
    );
    return {
      device_id: deviceId,
      platform,
      ok: true,
      ...stats,
      fetched: (logs || []).length,
      pin_fetched: pinRaw,
    };
  }

  return {
    device_id: deviceId,
    platform,
    ok: false,
    error:
      platform === 'tuya'
        ? 'Sinkronisasi access log belum didukung untuk Tuya'
        : `Platform "${platform}" tidak didukung untuk sync`,
    inserted: 0,
    skipped: 0,
  };
}

function priorityBleWaiting(gateway, deviceId) {
  try {
    if (!gateway || typeof gateway.clientForDevice !== 'function') return false;
    const client = gateway.clientForDevice(deviceId).client;
    return !!(client && typeof client.hasPriorityBleWaiter === 'function'
      && client.hasPriorityBleWaiter());
  } catch (_) {
    return false;
  }
}

function listPrioritySyncLocks(store) {
  const locks = store.listSmartlocks().filter((l) => isSyncableLock(store, l));
  // Hanya gerbang + kamar yang punya sewa aktif ber-PIN (hindari lock mati).
  const activePinRooms = new Set();
  try {
    for (const r of store.listRentals({ status: 'active' }) || []) {
      if (r.pin && r.lock_device_id) activePinRooms.add(String(r.lock_device_id));
      if (r.pin && r.pin_device_id) activePinRooms.add(String(r.pin_device_id));
    }
  } catch (_) {
    /* ignore */
  }
  const filtered = locks.filter((l) => {
    if (store.findGateReaderByDevice(l.device_id)) return true;
    if (activePinRooms.has(String(l.device_id))) return true;
    // last_seen dalam 7 hari → masih relevan
    const seen = Number(l.last_seen_ms) || 0;
    return seen > Date.now() - 7 * 86400000;
  });
  filtered.sort((a, b) => {
    const aPin = activePinRooms.has(String(a.device_id)) ? 0 : 1;
    const bPin = activePinRooms.has(String(b.device_id)) ? 0 : 1;
    if (aPin !== bPin) return aPin - bPin;
    const ag = store.findGateReaderByDevice(a.device_id) ? 0 : 1;
    const bg = store.findGateReaderByDevice(b.device_id) ? 0 : 1;
    if (ag !== bg) return ag - bg;
    return (Number(b.last_seen_ms) || 0) - (Number(a.last_seen_ms) || 0);
  });
  return filtered;
}

async function syncAllAccessLogs({
  store,
  gateway,
  days = 14,
  manual = false,
}) {
  const locks = listPrioritySyncLocks(store);
  const results = [];
  let inserted = 0;
  let skipped = 0;
  let errors = 0;
  let pinFetched = 0;
  const started = Date.now();
  // Manual (klik Sinkron): cukup waktu bangunkan tiap lock (~45s connect + baca).
  // Background: lebih ketat supaya tidak menahan BLE lama.
  const budgetMs = manual ? 180_000 : 55_000;

  console.log(
    `[access-log] sync start (${manual ? 'manual' : 'bg'})` +
      ` devices=${locks.length} budget=${Math.round(budgetMs / 1000)}s`
  );

  for (const lock of locks) {
    if (!manual && priorityBleWaiting(gateway, lock.device_id)) {
      results.push({
        device_id: lock.device_id,
        platform: lock.platform,
        ok: false,
        error: 'Dilewati: ada kirim PIN yang menunggu',
        inserted: 0,
        skipped: 0,
      });
      errors += 1;
      continue;
    }
    const elapsed = Date.now() - started;
    if (elapsed > budgetMs) {
      results.push({
        device_id: lock.device_id,
        platform: lock.platform,
        ok: false,
        error: 'Dilewati: batas waktu sync keseluruhan',
        inserted: 0,
        skipped: 0,
      });
      errors += 1;
      continue;
    }
    try {
      const r = await syncDeviceAccessLogs({
        store,
        gateway,
        deviceId: lock.device_id,
        days,
        manual,
      });
      results.push(r);
      inserted += r.inserted || 0;
      skipped += r.skipped || 0;
      pinFetched += r.pin_fetched || 0;
      if (!r.ok) errors += 1;
    } catch (e) {
      errors += 1;
      results.push({
        device_id: lock.device_id,
        platform: lock.platform,
        ok: false,
        error: e.message,
        inserted: 0,
        skipped: 0,
      });
    }
  }
  return {
    devices: results.length,
    inserted,
    skipped,
    errors,
    pin_fetched: pinFetched,
    results,
  };
}

/**
 * Import operation_logs yang ikut dikembalikan remote unlock (link hangat).
 * Fokus PIN — ini jalur paling andal saat sync Access Log gagal karena sleep.
 */
function importOperationLogsFromUnlockResult(store, deviceId, result) {
  const logs = result && result.operation_logs;
  if (!Array.isArray(logs) || logs.length === 0) {
    return { inserted: 0, skipped: 0 };
  }
  const stats = importBleRecords(store, deviceId, logs, {
    skipAdminMethods: true,
  });
  const pinRaw = (logs || []).filter((l) => Number(l.recordType) === 4).length;
  console.log(
    `[access-log] warm-import device=${deviceId} raw=${logs.length}` +
      ` pin_raw=${pinRaw} +${stats.inserted} skip=${stats.skipped}`
  );
  return stats;
}

const METHOD_LABEL = {
  pin: 'PIN penyewa',
  remote: 'Remote unlock',
  app: 'Aplikasi',
  ic: 'Kartu IC',
  fingerprint: 'Fingerprint',
  key: 'Kunci mekanik',
  other: 'Lainnya',
  unknown: 'Tidak diketahui',
};

const TARGET_LABEL = {
  room: 'Smartlock kamar',
  gate: 'Gerbang utama',
  unassigned: 'Lock belum di-assign',
  unknown: 'Tidak diketahui',
};

const ACTOR_LABEL = {
  tenant: 'Penyewa',
  admin: 'Admin',
  unknown: 'Tidak diketahui',
};

module.exports = {
  recordRemoteUnlock,
  syncDeviceAccessLogs,
  syncAllAccessLogs,
  withAccessLogSyncLock,
  importTtlockCloudRecords,
  importBleRecords,
  importOperationLogsFromUnlockResult,
  parseBleOperateDate,
  methodFromTtlockCloudType,
  methodFromBleType,
  METHOD_LABEL,
  TARGET_LABEL,
  ACTOR_LABEL,
};
