'use strict';

/**
 * Bersihkan Access Log hasil impor BLE lalu reset watermark supaya operation
 * log ditarik ulang dari awal.
 *
 * Dipakai sekali setelah RTC lock dikalibrasi: record lama di lock ditulis
 * dengan jam yang salah, jadi entri yang terlanjur masuk perlu dibuang dan
 * diimpor ulang dengan koreksi skew.
 */

const path = require('node:path');
const { Store } = require('../src/db');

const DEVICES = process.argv.slice(2);
if (DEVICES.length === 0) {
  console.error('Usage: node scripts/reset-ble-access-logs.js <device_id> [...]');
  process.exit(1);
}

const store = new Store(path.join(__dirname, '..', 'data', 'luckey.db'));

for (const deviceId of DEVICES) {
  const info = store.db
    .prepare("DELETE FROM access_logs WHERE source = 'simplo_ble' AND device_id = ?")
    .run(deviceId);
  for (const key of ['max_seq', 'low_seq']) {
    store.setSetting(`access_log.${key}.${deviceId}`, null);
  }
  console.log(`${deviceId}: ${info.changes} entri dihapus, watermark direset`);
}
