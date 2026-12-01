'use strict';

const { platformDisplayName } = require('./lock-gateway');

/**
 * Sinkronisasi PIN sewa aktif ke reader gerbang properti.
 */

const _rentalPinLocks = new Map();
const _propertyGateLocks = new Map();

function isPinAlreadyGoneError(msg) {
  const m = String(msg || '').toLowerCase();
  return (
    m.includes('sudah tidak ada') ||
    m.includes('not found') ||
    m.includes('tidak ditemukan')
  );
}

async function withKeyedLock(map, key, fn) {
  const prev = map.get(key);
  let release;
  const myTurn = new Promise((r) => { release = r; });
  map.set(key, prev ? prev.then(() => myTurn) : myTurn);
  if (prev) {
    try { await prev; } catch (_) {}
  }
  try {
    return await fn();
  } finally {
    release();
    if (map.get(key) === myTurn) map.delete(key);
  }
}

function withRentalPinLock(rentalId, fn) {
  return withKeyedLock(_rentalPinLocks, String(rentalId), fn);
}

function withPropertyGateLock(propertyId, fn) {
  return withKeyedLock(_propertyGateLocks, String(propertyId), fn);
}

function resolvePropertyId(store, rental) {
  if (rental.property_id) return rental.property_id;
  const room = store.getRoom(rental.room_id);
  return room ? room.property_id : null;
}

function resolveGatePinDeleteTarget(store, gateway, rental, syncRowHint = undefined) {
  const propertyId = resolvePropertyId(store, rental);
  if (!propertyId) return null;

  const gate = store.getPropertyGateReader(propertyId);
  if (!gate || !gate.device_id) return null;

  const syncRow =
    syncRowHint !== undefined ? syncRowHint : store.getGatePinSync(rental.id);
  const pin = (syncRow && syncRow.pin) || rental.pin;
  if (!pin) return null;

  let pinPasswordId = syncRow && syncRow.pin_password_id;
  if (!pinPasswordId) {
    const { platform } = gateway.getPinPolicy(gate.device_id);
    if (platform === 'ttlock-ble-mqtt') {
      pinPasswordId = `ble:${pin}`;
    }
  }
  if (!pinPasswordId) return null;

  return {
    rental_id: rental.id,
    gate_device_id: syncRow ? syncRow.gate_device_id : gate.device_id,
    pin,
    pin_password_id: pinPasswordId,
  };
}

function collectGatePinsToRemove(rental, syncRow, extraPinsToPurge = []) {
  const pins = new Set();
  for (const p of pinsFromGateSyncRow(syncRow)) pins.add(p);
  if (rental?.pin) pins.add(String(rental.pin));
  for (const raw of extraPinsToPurge) {
    const pin = String(raw || '').trim();
    if (/^\d{4,6}$/.test(pin)) pins.add(pin);
  }
  return [...pins];
}

async function deleteGatePinEntry(gateway, target, { tolerant = false } = {}) {
  if (!target || !target.gate_device_id) {
    return { removed: false, skipped: true };
  }

  let passwordId = target.pin_password_id;
  if (!passwordId && target.pin) {
    const { platform } = gateway.getPinPolicy(target.gate_device_id);
    if (platform === 'ttlock-ble-mqtt') {
      passwordId = `ble:${target.pin}`;
    }
  }
  if (!passwordId) {
    return { removed: false, skipped: true, reason: 'no_password_id' };
  }

  try {
    await gateway.deleteSingleTempPassword(passwordId, target.gate_device_id, {
      priority: 'gate',
    });
    return { removed: true, pin: target.pin };
  } catch (e) {
    if (tolerant) {
      if (isPinAlreadyGoneError(e.message)) {
        return { removed: true, skipped: true, already_gone: true };
      }
      console.warn(
        `[gate-reader] gagal hapus satu PIN gerbang (tolerant) ` +
          `(rental=${target.rental_id} device=${target.gate_device_id}): ${e.message}`
      );
      return { removed: false, skipped: true, error: e.message };
    }
    console.warn(
      `[gate-reader] gagal hapus satu PIN gerbang ` +
        `(rental=${target.rental_id} device=${target.gate_device_id}): ${e.message}`
    );
    throw e;
  }
}

/**
 * Satu round-trip ke reader gerbang: hapus PIN lama (jika ada) + tambah baru
 * dalam satu sesi BLE via revokePasswordId — bukan delete + add terpisah.
 */
async function upsertGatePinOnDevice(store, gateway, rental, pin, {
  existing = null,
  force = false,
  commitSync = true,
  extraPinsToPurge = [],
} = {}) {
  const propertyId = resolvePropertyId(store, rental);
  const gate = store.getPropertyGateReader(propertyId);
  if (!gate || !gate.device_id) {
    return { synced: false, skipped: true, reason: 'no_gate_reader' };
  }

  const expectedPin = String(pin);
  const policy = gateway.getPinPolicy(gate.device_id);
  if (!pinMatchesPolicy(expectedPin, policy)) {
    const e = new Error(
      `PIN kamar (${expectedPin.length} digit) tidak cocok dengan reader gerbang ` +
        `(${policy.min === policy.max ? policy.min : `${policy.min}-${policy.max}`} digit, ` +
        `platform ${platformDisplayName(policy.platform)}). ` +
        'Sesuaikan platform lock kamar & reader gerbang, atau generate ulang PIN.'
    );
    e.status = 400;
    throw e;
  }

  const syncRow = existing !== undefined ? existing : store.getGatePinSync(rental.id);
  if (
    !force &&
    syncRow &&
    syncRow.gate_device_id === gate.device_id &&
    syncRow.pin === expectedPin &&
    syncRow.pin_password_id
  ) {
    return { synced: true, action: 'unchanged', rental_id: rental.id };
  }

  const pinChanging = !syncRow || String(syncRow.pin) !== expectedPin;
  // Hapus semua PIN yang pernah di-push ke gerbang (known_pins) sebelum add.
  const pinsToPurge = collectGatePinsToPurge(
    syncRow,
    expectedPin,
    pinChanging,
    force,
    extraPinsToPurge
  );
  const revokePin = pinsToPurge.find((p) => String(p) !== expectedPin);
  const revokePasswordId = revokePin ? `ble:${revokePin}` : undefined;

  const result = await gateway.createTempPassword({
    deviceId: gate.device_id,
    name: `Gerbang · ${rental.property_name || 'Properti'} Kamar ${rental.room_number}`.slice(0, 32),
    password: expectedPin,
    effectiveTime: rental.start_at,
    invalidTime: rental.end_at,
    revokePasswordId,
    extraPinsToPurge: pinsToPurge,
    priority: 'gate',
  });

  const syncPayload = {
    rentalId: rental.id,
    gateDeviceId: gate.device_id,
    pin: expectedPin,
    pinPasswordId: result.id,
    extraKnownPins: [...pinsToPurge, expectedPin],
  };
  if (commitSync) {
    store.upsertGatePinSync(syncPayload);
  }

  return {
    synced: true,
    action: syncRow ? 'updated' : 'added',
    rental_id: rental.id,
    gate_device_id: gate.device_id,
    pin_password_id: result.id,
    sync_payload: syncPayload,
  };
}

function pinMatchesPolicy(pin, policy) {
  const pattern = new RegExp(`^\\d{${policy.min},${policy.max}}$`);
  return pattern.test(String(pin));
}

function parseKnownGatePins(syncRow) {
  if (!syncRow?.known_pins) return [];
  try {
    const parsed = JSON.parse(syncRow.known_pins);
    return Array.isArray(parsed) ? parsed.map((p) => String(p)) : [];
  } catch (_) {
    return [];
  }
}

function pinsFromGateSyncRow(syncRow) {
  const pins = new Set();
  if (syncRow?.pin) pins.add(String(syncRow.pin));
  for (const p of parseKnownGatePins(syncRow)) pins.add(p);
  return pins;
}

/** PIN historis di gate_pin_sync yang tidak lagi di daftar rental aktif — target hapus di lock. */
function collectStaleGatePinsForProperty(store, propertyId, expectedPinSet) {
  const stale = new Set();
  for (const row of store.listGatePinSyncForProperty(propertyId)) {
    for (const p of pinsFromGateSyncRow(row)) {
      if (!expectedPinSet.has(p)) stale.add(p);
    }
  }
  return stale;
}

function buildGateReconcilePurgeList(rental, syncRow) {
  const pins = new Set();
  if (rental?.pin) pins.add(String(rental.pin));
  for (const p of pinsFromGateSyncRow(syncRow)) pins.add(p);
  return [...pins];
}

function mergeGatePinsToDelete(store, propertyId, expectedRentals, extraPinsToPurge = []) {
  const expectedPinSet = new Set(expectedRentals.map((r) => String(r.pin)));
  const merged = new Set();
  for (const raw of extraPinsToPurge) {
    const pin = String(raw || '').trim();
    if (pin && /^\d{4,6}$/.test(pin) && !expectedPinSet.has(pin)) merged.add(pin);
  }
  for (const p of collectStaleGatePinsForProperty(store, propertyId, expectedPinSet)) {
    merged.add(p);
  }
  return [...merged];
}

function collectGatePinsToPurge(syncRow, expectedPin, pinChanging, force, extraPinsToPurge = []) {
  const pins = new Set();
  const expected = String(expectedPin);
  if (pinChanging || force) {
    for (const p of parseKnownGatePins(syncRow)) {
      const s = String(p);
      if (s && s !== expected) pins.add(s);
    }
    if (syncRow?.pin) {
      const s = String(syncRow.pin);
      if (s !== expected) pins.add(s);
    }
    for (const p of extraPinsToPurge) {
      const s = String(p || '');
      if (s && s !== expected) pins.add(s);
    }
  }
  return [...pins];
}

/** ID revoke untuk hapus PIN lama di reader gerbang (Simplo Bridge: ble:<pin>). */
function revokeIdForSyncedGatePin(syncRow) {
  if (!syncRow || !syncRow.pin) return undefined;
  const pin = String(syncRow.pin);
  if (!/^\d{4,6}$/.test(pin)) return syncRow.pin_password_id || undefined;
  // Pakai pin yang tercatat di sync (PIN yang benar-benar di-push ke gerbang),
  // bukan hanya pin_password_id — bisa kosong/stale setelah migrasi DB.
  return `ble:${pin}`;
}

async function removeRentalGatePin(
  store,
  gateway,
  rentalId,
  {
    force = false,
    rental: rentalHint = null,
    syncRowHint = undefined,
    extraPinsToPurge = [],
    deleteSyncRow = true,
  } = {}
) {
  const rental = rentalHint || store.getRental(rentalId);
  if (!rental) return { removed: false, skipped: true, reason: 'no_rental' };

  const propertyId = resolvePropertyId(store, rental);
  if (!propertyId) return { removed: false, skipped: true, reason: 'no_property' };

  const gate = store.getPropertyGateReader(propertyId);
  if (!gate || !gate.device_id) {
    return { removed: false, skipped: true, reason: 'no_gate_reader' };
  }

  const syncRow =
    syncRowHint !== undefined ? syncRowHint : store.getGatePinSync(rentalId);
  const pinsToRemove = collectGatePinsToRemove(rental, syncRow, extraPinsToPurge);
  if (pinsToRemove.length === 0) {
    return { removed: false, skipped: true, reason: 'no_gate_pin' };
  }

  const gateDeviceId = (syncRow && syncRow.gate_device_id) || gate.device_id;

  return withPropertyGateLock(propertyId, async () => {
    let removedCount = 0;
    let lastError = null;
    for (const pin of pinsToRemove) {
      try {
        const res = await deleteGatePinEntry(
          gateway,
          {
            rental_id: rentalId,
            gate_device_id: gateDeviceId,
            pin,
            pin_password_id: `ble:${pin}`,
          },
          { tolerant: force }
        );
        if (res.removed || res.already_gone) removedCount++;
      } catch (e) {
        lastError = e;
        if (!force) throw e;
        console.warn(
          `[gate-reader] cabut PIN gerbang force rental=${rentalId} pin=*****${pin.slice(-2)}: ${e.message}`
        );
      }
    }
    if (deleteSyncRow && (removedCount > 0 || force)) {
      store.deleteGatePinSync(rentalId);
    }
    return {
      removed: removedCount > 0,
      removed_count: removedCount,
      pins: pinsToRemove,
      gate_device_id: gateDeviceId,
      error: lastError?.message,
    };
  });
}

/**
 * Sinkron gerbang di background setelah lock kamar selesai — respons API lebih cepat.
 */
function schedulePropertyGateReconcile(store, gateway, propertyId, opts = {}) {
  setImmediate(() => {
    withPropertyGateLock(propertyId, async () => {
      try {
        const res = await reconcilePropertyGatePins(store, gateway, propertyId, opts);
        console.log(
          `[gate-reader] reconcile OK property=${propertyId} ` +
            `added=${res.added_count || 0} orphans=${res.orphans_removed_count || 0}`
        );
      } catch (e) {
        console.warn(`[gate-reader] reconcile gagal property=${propertyId}: ${e.message}`);
      }
    }).catch((e) => {
      console.warn(`[gate-reader] reconcile error property=${propertyId}: ${e.message}`);
    });
  });
}

function rentalStillExpectsGatePin(store, rentalId, pin) {
  const rental = store.getRental(rentalId);
  return Boolean(rental && rental.pin && String(rental.pin) === String(pin));
}

/**
 * Push + repair PIN gerbang untuk satu rental (retry 3x). Dipakai background sync
 * (generate-pin, revoke). Caller yang sudah memegang withRentalPinLock harus
 * pass skipRentalLock: true.
 */
async function runGatePinSync(
  store,
  gateway,
  rentalId,
  { extraPinsToPurge = [], syncRowBefore = null, skipRentalLock = false } = {}
) {
  const core = async () => {
    const rental = store.getRental(rentalId);
    if (!rental) return { success: false, reason: 'no_rental' };
    const propertyId = resolvePropertyId(store, rental);
    if (!propertyId) return { success: false, reason: 'no_property' };
    if (!store.getPropertyGateReader(propertyId)) {
      return { success: false, reason: 'no_gate_reader' };
    }

    const purge = new Set(
      (extraPinsToPurge || []).map((p) => String(p)).filter(Boolean)
    );
    const syncRow = syncRowBefore || store.getGatePinSync(rentalId);
    for (const p of pinsFromGateSyncRow(syncRow)) purge.add(p);

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
        const res = await withPropertyGateLock(propertyId, async () => {
          const syncRowHint =
            syncRowBefore !== null ? syncRowBefore : store.getGatePinSync(rentalId);
          const pushRes = await _pushRentalGatePinCore(store, gateway, rental, {
            force: true,
            extraPinsToPurge: [...purge],
            syncRowHint,
            deleteSyncRow: false,
          });
          const repairRes = await reconcilePropertyGatePins(store, gateway, propertyId, {
            extraPinsToPurge: [...purge],
          });
          if (!rental.pin && store.getGatePinSync(rentalId)) {
            store.deleteGatePinSync(rentalId);
          }
          return { push: pushRes, repair: repairRes };
        });
        const failed = res.repair?.failed || [];
        console.log(
          `[gate-reader] sync rental=${rentalId} property=${propertyId} ` +
            `attempt=${attempt}/3 push=${res.push?.action || 'n/a'} ` +
            `repair_added=${res.repair?.added_count || 0} ` +
            `repair_unchanged=${res.repair?.unchanged_count || 0} ` +
            `repair_failed=${failed.length} reconciled=${res.repair?.reconciled !== false}`
        );
        if (failed.length === 0 && res.repair?.reconciled !== false) {
          return { success: true, attempt, push: res.push, repair: res.repair };
        }
        lastErr = new Error(
          failed.map((f) => f.error).filter(Boolean).join('; ') || 'repair incomplete'
        );
      } catch (e) {
        lastErr = e;
        console.warn(
          `[gate-reader] sync attempt ${attempt}/3 rental=${rentalId}: ${e.message}`
        );
      }
    }
    console.warn(
      `[gate-reader] sync GAGAL rental=${rentalId} setelah 3 attempt: ${lastErr?.message || 'unknown'}`
    );
    return {
      success: false,
      error: lastErr?.message || 'repair incomplete',
    };
  };

  if (skipRentalLock) return core();
  return withRentalPinLock(rentalId, core);
}

/**
 * Cabut PIN rental dari reader gerbang: purge agresif (semua tipe) + reconcile orphan.
 * Dipakai saat revoke-pin / vacate — sukses jika semua PIN target terhapus.
 */
async function runGatePinRevoke(
  store,
  gateway,
  rentalId,
  {
    extraPinsToPurge = [],
    syncRowBefore = null,
    revokedPin = null,
    skipRentalLock = false,
  } = {}
) {
  const core = async () => {
    const rental = store.getRental(rentalId);
    if (!rental) return { success: false, reason: 'no_rental' };
    const propertyId = resolvePropertyId(store, rental);
    if (!propertyId) return { success: false, reason: 'no_property' };
    const gate = store.getPropertyGateReader(propertyId);
    if (!gate) return { success: false, reason: 'no_gate_reader' };

    const purge = new Set();
    for (const raw of extraPinsToPurge || []) {
      const pin = String(raw || '').trim();
      if (/^\d{4,6}$/.test(pin)) purge.add(pin);
    }
    const syncRow =
      syncRowBefore !== undefined && syncRowBefore !== null
        ? syncRowBefore
        : store.getGatePinSync(rentalId);
    for (const p of pinsFromGateSyncRow(syncRow)) purge.add(p);
    if (revokedPin && /^\d{4,6}$/.test(String(revokedPin))) {
      purge.add(String(revokedPin));
    }

    const pinsToDelete = [...purge];
    if (pinsToDelete.length === 0) {
      if (!rental.pin) store.deleteGatePinSync(rentalId);
      return { success: true, reason: 'no_pins' };
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) {
          await new Promise((r) => setTimeout(r, 1500 * attempt));
        }
        const res = await withPropertyGateLock(propertyId, async () => {
          const purgeRes = await gateway.purgeGatePins(gate.device_id, pinsToDelete, {
            priority: 'gate',
          });
          const repairRes = await reconcilePropertyGatePins(store, gateway, propertyId, {
            extraPinsToPurge: pinsToDelete,
          });
          if (!rental.pin) store.deleteGatePinSync(rentalId);
          return { purge: purgeRes, repair: repairRes };
        });

        const orphansRemoved = new Set(
          (res.repair?.orphans_removed || [])
            .filter((o) => o.removed)
            .map((o) => String(o.pin))
        );
        const purged = new Set((res.purge?.purged || []).map((p) => String(p)));
        const unresolved = pinsToDelete.filter((pin) => {
          const p = String(pin);
          return !purged.has(p) && !orphansRemoved.has(p);
        });

        console.log(
          `[gate-reader] revoke rental=${rentalId} property=${propertyId} ` +
            `attempt=${attempt}/3 purged=${purged.size} orphans=${res.repair?.orphans_removed_count || 0} ` +
            `unresolved=${unresolved.length}`
        );

        if (unresolved.length === 0) {
          return { success: true, attempt, ...res };
        }
        lastErr = new Error(
          `${unresolved.length} PIN masih di gerbang (${unresolved.map((p) => `*****${p.slice(-2)}`).join(', ')})`
        );
      } catch (e) {
        lastErr = e;
        console.warn(
          `[gate-reader] revoke attempt ${attempt}/3 rental=${rentalId}: ${e.message}`
        );
      }
    }
    console.warn(
      `[gate-reader] revoke GAGAL rental=${rentalId} setelah 3 attempt: ${lastErr?.message || 'unknown'}`
    );
    return {
      success: false,
      error: lastErr?.message || 'revoke incomplete',
    };
  };

  if (skipRentalLock) return core();
  return withRentalPinLock(rentalId, core);
}

/**
 * Setelah perubahan PIN kamar — push + repair di background (lock kamar sudah selesai).
 */
function scheduleGatePinSync(
  store,
  gateway,
  rentalId,
  { extraPinsToPurge = [], syncRowBefore = null } = {}
) {
  setImmediate(() => {
    runGatePinSync(store, gateway, rentalId, {
      extraPinsToPurge,
      syncRowBefore,
    })
      .then((res) => {
        if (res.success) {
          console.log(
            `[gate-reader] background sync OK rental=${rentalId} ` +
              `push=${res.push?.action || 'n/a'}`
          );
        } else {
          console.warn(
            `[gate-reader] background sync gagal rental=${rentalId}: ${res.error || res.reason || 'unknown'}`
          );
        }
      })
      .catch((e) => {
        console.warn(`[gate-reader] background sync error rental=${rentalId}: ${e.message}`);
      });
  });
}

async function _pushRentalGatePinCore(
  store,
  gateway,
  rental,
  {
    force = false,
    extraPinsToPurge = [],
    syncRowHint = undefined,
    deleteSyncRow = true,
  } = {}
) {
  if (!rental.pin) {
    return removeRentalGatePin(store, gateway, rental.id, {
      force: true,
      rental,
      syncRowHint,
      extraPinsToPurge,
      deleteSyncRow,
    });
  }

  const now = Math.floor(Date.now() / 1000);
  if (rental.status !== 'active' || Number(rental.end_at) < now) {
    return removeRentalGatePin(store, gateway, rental.id, {
      force: true,
      rental,
      syncRowHint,
      extraPinsToPurge,
      deleteSyncRow,
    });
  }

  return upsertGatePinOnDevice(store, gateway, rental, rental.pin, {
    force,
    extraPinsToPurge,
  });
}

async function pushRentalGatePin(store, gateway, rental, opts = {}) {
  if (!rental.property_id) {
    const room = store.getRoom(rental.room_id);
    if (room) rental.property_id = room.property_id;
  }
  if (!rental.property_id) {
    return { synced: false, skipped: true, reason: 'no_property' };
  }

  return withPropertyGateLock(rental.property_id, () =>
    _pushRentalGatePinCore(store, gateway, rental, opts)
  );
}

/**
 * Bandingkan PIN aktif di database (semua kamar properti) dengan PIN di reader gerbang:
 * 1) Hapus orphan di lock (PIN tidak ada di daftar rental aktif)
 * 2) Tulis PIN yang ada di DB tapi belum ada di lock
 * 3) Perbarui baris gate_pin_sync & bersihkan baris stale
 */
async function reconcilePropertyGatePins(
  store,
  gateway,
  propertyId,
  { extraPinsToPurge = [], forceClear = false } = {}
) {
  const gate = store.getPropertyGateReader(propertyId);
  if (!gate) {
    return { synced: 0, skipped: true, results: [], orphans_removed: [], added: [] };
  }

  const policy = gateway.getPinPolicy(gate.device_id);
  const expectedRentals = [];
  const policyErrors = [];

  for (const rental of store.listActiveRentalsWithPinForProperty(propertyId)) {
    const pin = String(rental.pin);
    if (!pinMatchesPolicy(pin, policy)) {
      policyErrors.push({
        rental_id: rental.id,
        ok: false,
        error: `PIN kamar (${pin.length} digit) tidak cocok reader gerbang`,
      });
      continue;
    }
    expectedRentals.push(rental);
  }

  const expectedPayload = expectedRentals.map((r) => ({
    rental_id: r.id,
    pin: String(r.pin),
    start_at: r.start_at,
    end_at: r.end_at,
    room_number: r.room_number,
    tenant_name: r.tenant_name,
  }));

  const pinsToDelete = mergeGatePinsToDelete(
    store,
    propertyId,
    expectedRentals,
    extraPinsToPurge
  );

  let reconcileResult;
  try {
    reconcileResult = await gateway.reconcileGateDevice(gate.device_id, {
      expected: expectedPayload,
      extraPinsToDelete: pinsToDelete,
      priority: 'gate',
      forceClear,
    });
  } catch (e) {
    const lockReadError = e.message;
    console.warn(`[gate-reader] reconcile BLE gagal: ${e.message}`);
    return {
      reconciled: false,
      synced: 0,
      skipped: 0,
      added_count: 0,
      unchanged_count: 0,
      orphans_removed_count: 0,
      total: expectedRentals.length,
      results: [
        ...policyErrors,
        ...expectedRentals.map((r) => ({
          rental_id: r.id,
          ok: false,
          error: lockReadError,
        })),
      ],
      orphans_removed: [],
      added: [],
      unchanged: [],
      gate_device_id: gate.device_id,
      lock_read_error: lockReadError,
    };
  }

  const lockPinSet = new Set();
  for (const p of reconcileResult.verified_pins || []) {
    lockPinSet.add(String(p));
  }
  for (const p of reconcileResult.lock_pins || []) {
    if (p.password) lockPinSet.add(String(p.password));
  }

  const expectedRentalIds = new Set(expectedRentals.map((r) => r.id));
  for (const row of store.listGatePinSyncForProperty(propertyId)) {
    if (!expectedRentalIds.has(row.rental_id)) {
      store.deleteGatePinSync(row.rental_id);
    }
  }

  const results = [...policyErrors];
  const added = reconcileResult.added || [];
  const unchanged = reconcileResult.unchanged || [];
  const orphansRemoved = reconcileResult.orphans_removed || [];
  const failed = reconcileResult.failed || [];

  for (const row of unchanged) {
    if (!lockPinSet.has(String(row.pin))) continue;
    store.upsertGatePinSync({
      rentalId: row.rental_id,
      gateDeviceId: gate.device_id,
      pin: row.pin,
      pinPasswordId: `ble:${row.pin}`,
    });
    results.push({
      rental_id: row.rental_id,
      ok: true,
      synced: true,
      action: 'unchanged',
    });
  }

  for (const row of added) {
    if (!lockPinSet.has(String(row.pin))) {
      if (rentalStillExpectsGatePin(store, row.rental_id, row.pin)) {
        store.upsertGatePinSync({
          rentalId: row.rental_id,
          gateDeviceId: gate.device_id,
          pin: row.pin,
          pinPasswordId: `ble:${row.pin}`,
          extraKnownPins: [row.pin],
        });
        results.push({
          rental_id: row.rental_id,
          ok: true,
          synced: true,
          action: 'added',
          trusted: true,
          gate_device_id: gate.device_id,
          pin_password_id: `ble:${row.pin}`,
        });
        continue;
      }
      failed.push({
        rental_id: row.rental_id,
        pin: row.pin,
        error: 'Add dilaporkan OK tapi PIN tidak terbaca di lock',
      });
      store.deleteGatePinSync(row.rental_id);
      continue;
    }
    store.upsertGatePinSync({
      rentalId: row.rental_id,
      gateDeviceId: gate.device_id,
      pin: row.pin,
      pinPasswordId: `ble:${row.pin}`,
      extraKnownPins: [row.pin],
    });
    results.push({
      rental_id: row.rental_id,
      ok: true,
      synced: true,
      action: 'added',
      gate_device_id: gate.device_id,
      pin_password_id: `ble:${row.pin}`,
    });
  }

  for (const row of failed) {
    const pin = row.pin || store.getGatePinSync(row.rental_id)?.pin;
    if (!rentalStillExpectsGatePin(store, row.rental_id, pin)) {
      store.deleteGatePinSync(row.rental_id);
    }
    results.push({
      rental_id: row.rental_id,
      ok: false,
      error: row.error,
    });
  }

  for (const row of orphansRemoved) {
    if (row.pin) store.purgeGatePinFromSyncState(gate.device_id, row.pin);
  }

  return {
    reconciled: failed.length === 0,
    synced: results.filter((r) => r.ok && r.synced).length,
    skipped: results.filter((r) => r.ok && r.action === 'unchanged').length,
    added_count: added.filter((a) => lockPinSet.has(String(a.pin))).length,
    unchanged_count: unchanged.filter((u) => lockPinSet.has(String(u.pin))).length,
    orphans_removed_count: orphansRemoved.filter((o) => o.removed).length,
    total: expectedRentals.length,
    results,
    orphans_removed: orphansRemoved,
    added,
    unchanged,
    failed,
    gate_device_id: gate.device_id,
    lock_pin_count: lockPinSet.size,
  };
}

async function syncPropertyGatePins(store, gateway, propertyId, opts = {}) {
  const gate = store.getPropertyGateReader(propertyId);
  if (!gate) {
    return { synced: 0, skipped: true, results: [] };
  }
  return withPropertyGateLock(propertyId, () =>
    reconcilePropertyGatePins(store, gateway, propertyId, opts)
  );
}

function buildGatePinView(
  store,
  gateway,
  propertyId,
  lockPins,
  { lockRead = false, onlyOnLock = false, supplementFromSync = false } = {}
) {
  const gate = store.getPropertyGateReader(propertyId);
  const policy = gate ? gateway.getPinPolicy(gate.device_id) : null;
  const lockPinSet = new Set(
    (lockPins || []).map((p) => String(p.password)).filter((p) => /^\d{4,6}$/.test(p))
  );
  if (supplementFromSync && lockPinSet.size === 0) {
    for (const s of store.listGatePinSyncForProperty(propertyId)) {
      if (s.pin && /^\d{4,6}$/.test(String(s.pin))) {
        lockPinSet.add(String(s.pin));
      }
    }
  }
  const lockByPin = new Map(
    (lockPins || []).map((p) => [String(p.password), p])
  );

  const pins = [];
  const missingOnLock = [];
  const expectedPinSet = new Set();

  for (const rental of store.listActiveRentalsWithPinForProperty(propertyId)) {
    const password = String(rental.pin || '');
    if (!password) continue;
    if (policy && !pinMatchesPolicy(password, policy)) continue;
    expectedPinSet.add(password);
    const onLock = lockPinSet.has(password);
    const lockRow = lockByPin.get(password);
    const row = {
      id: `ble:${password}`,
      password,
      pin_type: lockRow?.pin_type || 'period',
      effective_time: lockRow?.effective_time ?? rental.start_at ?? null,
      invalid_time: lockRow?.invalid_time ?? rental.end_at ?? null,
      rental_id: rental.id,
      room_number: rental.room_number,
      tenant_name: rental.tenant_name,
      on_lock: onLock,
      in_sync_db: Boolean(store.getGatePinSync(rental.id)),
      orphan: false,
      missing_on_lock: lockRead && !onLock,
      status: lockRead ? (onLock ? 'on_lock' : 'missing_on_lock') : 'db_expected',
    };
    if (lockRead && !onLock) {
      missingOnLock.push(row);
      if (onlyOnLock) continue;
    }
    if (!lockRead && onlyOnLock) continue;
    pins.push(row);
  }

  for (const p of lockPins || []) {
    const password = String(p.password || '');
    if (!password || expectedPinSet.has(password)) continue;
    pins.push({
      id: p.id || `ble:${password}`,
      password,
      pin_type: p.pin_type || null,
      effective_time: p.effective_time ?? null,
      invalid_time: p.invalid_time ?? null,
      rental_id: null,
      room_number: null,
      tenant_name: null,
      on_lock: true,
      in_sync_db: false,
      orphan: true,
      missing_on_lock: false,
      status: 'orphan_on_lock',
    });
  }

  return { pins, missing_on_lock: missingOnLock };
}

async function listGateReaderPins(store, gateway, propertyId, { refresh = false } = {}) {
  const gate = store.getPropertyGateReader(propertyId);
  if (!gate?.device_id) {
    const e = new Error('Reader gerbang belum diaktifkan untuk properti ini');
    e.status = 400;
    throw e;
  }
  const { platform } = gateway.getPinPolicy(gate.device_id);
  let lockPins = [];
  let source = 'db';
  let lockReadError = null;

  if (refresh) {
    try {
      lockPins = await gateway.listTempPasswords({
        deviceId: gate.device_id,
        valid: true,
        refresh: true,
        priority: 'gate',
      });
      source = 'lock';
    } catch (e) {
      lockReadError = e.message;
      source = 'db';
    }
  }

  const lockReadOk = refresh && !lockReadError;
  const view = buildGatePinView(store, gateway, propertyId, lockPins, {
    lockRead: lockReadOk,
    onlyOnLock: lockReadOk,
    supplementFromSync: lockReadOk && lockPins.length === 0,
  });

  return {
    device_id: gate.device_id,
    platform,
    source: lockReadOk ? 'lock' : source,
    lock_read_error: lockReadError,
    pins: view.pins,
    missing_on_lock_pins: view.missing_on_lock,
    on_lock_count: view.pins.filter((p) => p.on_lock).length,
    missing_on_lock_count: view.missing_on_lock.length,
    orphan_count: view.pins.filter((p) => p.orphan).length,
  };
}

async function deleteGatePinFromDevice(store, gateway, propertyId, pin) {
  const gate = store.getPropertyGateReader(propertyId);
  if (!gate?.device_id) {
    const e = new Error('Reader gerbang belum diaktifkan untuk properti ini');
    e.status = 400;
    throw e;
  }
  const pinStr = String(pin || '').trim();
  if (!/^\d{4,6}$/.test(pinStr)) {
    const e = new Error('PIN harus 4-6 digit angka');
    e.status = 400;
    throw e;
  }

  return withPropertyGateLock(propertyId, async () => {
    let del = { removed: false };
    try {
      del = await deleteGatePinEntry(
        gateway,
        {
          rental_id: null,
          gate_device_id: gate.device_id,
          pin: pinStr,
          pin_password_id: `ble:${pinStr}`,
        },
        { tolerant: false }
      );
    } catch (e) {
      console.warn(
        `[gate-reader] hapus PIN ${pinStr} gagal, coba reconcile clear+rebuild: ${e.message}`
      );
    }

    let lockPins = [];
    try {
      lockPins = await gateway.listTempPasswords({
        deviceId: gate.device_id,
        valid: true,
        refresh: true,
        priority: 'gate',
      });
    } catch (_) {}

    const stillOnLock = lockPins.some((p) => String(p.password) === pinStr);
    if (stillOnLock) {
      await reconcilePropertyGatePins(store, gateway, propertyId, {
        extraPinsToPurge: [pinStr],
      });
      try {
        lockPins = await gateway.listTempPasswords({
          deviceId: gate.device_id,
          valid: true,
          refresh: true,
          priority: 'gate',
        });
      } catch (_) {}
      if (lockPins.some((p) => String(p.password) === pinStr)) {
        const e = new Error(
          `PIN ${pinStr} masih ada di lock gerbang setelah hapus dan sinkron. Sentuh keypad lalu coba lagi.`
        );
        e.status = 500;
        throw e;
      }
      del = { removed: true, method: 'clear_rebuild' };
    }

    const dbChanged = store.purgeGatePinFromSyncState(gate.device_id, pinStr);
    return {
      removed: del.removed || del.already_gone || !stillOnLock,
      pin: pinStr,
      device_id: gate.device_id,
      sync_rows_updated: dbChanged,
      method: del.method,
    };
  });
}

async function revokeAllGatePinsForDevice(store, gateway, deviceId) {
  const rows = store.listGatePinSyncForDevice(deviceId);
  const results = [];
  for (const row of rows) {
    try {
      await deleteGatePinEntry(gateway, row, { tolerant: true });
      results.push({ rental_id: row.rental_id, removed: true });
    } catch (e) {
      results.push({ rental_id: row.rental_id, removed: false, error: e.message });
    }
    store.deleteGatePinSync(row.rental_id);
  }
  return results;
}

module.exports = {
  withRentalPinLock,
  runGatePinSync,
  runGatePinRevoke,
  scheduleGatePinSync,
  schedulePropertyGateReconcile,
  buildGateReconcilePurgeList,
  pushRentalGatePin,
  removeRentalGatePin,
  reconcilePropertyGatePins,
  syncPropertyGatePins,
  listGateReaderPins,
  deleteGatePinFromDevice,
  revokeAllGatePinsForDevice,
  resolveGatePinDeleteTarget,
};
