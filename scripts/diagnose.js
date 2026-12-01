'use strict';

/**
 * Quick diagnostic to identify which Tuya service tiers are authorized
 * for the current cloud project + device. Run with:
 *   node scripts/diagnose.js
 */

require('dotenv').config();
const { TuyaClient } = require('../src/tuya');

const tuya = new TuyaClient({
  baseUrl: process.env.TUYA_BASE_URL,
  clientId: process.env.TUYA_CLIENT_ID,
  clientSecret: process.env.TUYA_CLIENT_SECRET,
});

const deviceId = process.env.TUYA_DEVICE_ID;

const checks = [
  {
    name: 'IoT Core — token',
    run: () => tuya.getAccessToken().then(() => 'OK'),
  },
  {
    name: 'IoT Core — device info',
    run: () =>
      tuya
        .request({ method: 'GET', path: `/v1.0/iot-03/devices/${deviceId}` })
        .then(() => 'OK'),
  },
  {
    name: 'IoT Core — device status',
    run: () =>
      tuya
        .request({
          method: 'GET',
          path: `/v1.0/iot-03/devices/${deviceId}/status`,
        })
        .then(() => 'OK'),
  },
  {
    name: 'Smart Lock — remote unlock config',
    run: () =>
      tuya
        .request({
          method: 'GET',
          path: `/v1.0/devices/${deviceId}/door-lock/remote-unlocks`,
        })
        .then(() => 'OK'),
  },
  {
    name: 'Smart Lock — list temp passwords',
    run: () =>
      tuya
        .request({
          method: 'GET',
          path: `/v1.0/devices/${deviceId}/door-lock/temp-passwords`,
          query: { valid: 'true' },
        })
        .then(() => 'OK'),
  },
  {
    name: 'Smart Lock — password ticket (write)',
    run: () =>
      tuya
        .request({
          method: 'POST',
          path: `/v1.0/smart-lock/devices/${deviceId}/password-ticket`,
        })
        .then(() => 'OK'),
  },
];

(async () => {
  console.log(`Endpoint : ${process.env.TUYA_BASE_URL}`);
  console.log(`Device   : ${deviceId}`);
  console.log('');
  for (const c of checks) {
    process.stdout.write(`  ${c.name.padEnd(46)} `);
    try {
      const out = await c.run();
      console.log('\u2713 ' + out);
    } catch (e) {
      const code = e.tuya ? e.tuya.code : '';
      console.log(`\u2717 ${code} ${e.message}`);
    }
  }
})();
