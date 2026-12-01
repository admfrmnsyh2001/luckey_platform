'use strict';
require('dotenv').config();
const crypto = require('node:crypto');
const Pulsar = require('pulsar-client');

const id = process.env.TUYA_CLIENT_ID;
const secret = process.env.TUYA_CLIENT_SECRET;
const url = process.env.TUYA_PULSAR_URL || 'pulsar+ssl://mqe-sg.iotbing.com:7285/';
const password = crypto.createHash('md5').update(id + secret).digest('hex').slice(8, 24);

console.log('clientId :', id);
console.log('password :', password, '(', password.length, 'chars )');
console.log('url      :', url);

Pulsar.Client.setLogLevel(Pulsar.LogLevel.INFO);

(async () => {
  const client = new Pulsar.Client({
    serviceUrl: url,
    operationTimeoutSeconds: 15,
    authentication: new Pulsar.AuthenticationBasic({ username: id, password }),
  });
  try {
    const consumer = await client.subscribe({
      topic: `persistent://${id}/out/event`,
      subscription: `${id}-sub`,
      subscriptionType: 'Failover',
      subscriptionInitialPosition: 'Latest',
    });
    console.log('SUBSCRIBED OK');
    consumer.close();
  } catch (e) {
    console.log('SUBSCRIBE FAIL:', e.message);
  }
  await client.close();
})();
