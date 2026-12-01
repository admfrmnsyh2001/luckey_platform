// Subscribe wildcard '#' untuk capture SEMUA traffic yang masuk
// ke HiveMQ broker. Berguna untuk diagnose ESP32 publish kemana.
const mqtt = require('mqtt');
const { execSync } = require('child_process');
const path = require('path');

// Pakai sqlite3 CLI bypass better-sqlite3 native binding mismatch.
const dbPath = path.join(__dirname, '..', 'data', 'luckey.db');
const raw = execSync(
  `sqlite3 ${dbPath} "SELECT key || '=' || value FROM app_settings WHERE key LIKE 'mqtt.%';"`,
  { encoding: 'utf8' }
);
const cfg = {};
for (const line of raw.split('\n')) {
  const eq = line.indexOf('=');
  if (eq > 0) cfg[line.slice(0, eq)] = line.slice(eq + 1);
}

let url = cfg['mqtt.url'];
if (url && !url.includes('://')) {
  url = (url.endsWith(':8883') ? 'mqtts://' : 'mqtt://') + url;
}

console.log('Sniffing broker:', url);
console.log('Username:', cfg['mqtt.username']);
console.log('Topic prefix:', cfg['mqtt.topic_prefix']);
console.log('Subscribing to "#" for 90 seconds...');
console.log('---');

const client = mqtt.connect(url, {
  username: cfg['mqtt.username'],
  password: cfg['mqtt.password'],
  clientId: 'luckey-sniffer-' + Date.now(),
  rejectUnauthorized: true,
});

client.on('connect', () => {
  console.log('[sniffer] CONNECTED');
  client.subscribe('#', { qos: 0 }, (err) => {
    if (err) console.error('[sniffer] subscribe error:', err.message);
    else console.log('[sniffer] subscribed to "#"');
  });
});

client.on('error', (e) => console.error('[sniffer] ERROR:', e.message));

client.on('message', (topic, payload) => {
  const ts = new Date().toISOString().slice(11, 23);
  let body = payload.toString('utf8').slice(0, 200);
  if (payload.length > 200) body += `... (${payload.length} bytes total)`;
  console.log(`[${ts}] ${topic}`);
  console.log(`           ${body}`);
});

setTimeout(() => {
  console.log('---');
  console.log('[sniffer] 90s timeout — disconnecting');
  client.end(true, {}, () => process.exit(0));
}, 90000);
