'use strict';

const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const tls = require('tls');
const nodeCrypto = require('crypto');
const DeepalClient = require('../lib/DeepalClient');
const { aesCbcEncrypt, aesCbcDecrypt, canonicalString } = require('../lib/crypto');
const { parsePublish, connackKeepalive } = require('../lib/mqtt');

/** Replace fetch with a fake gateway; `routes` maps a path suffix to a handler(body, headers). */
function fakeGateway(routes) {
  const calls = [];
  global.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const body = JSON.parse(init.body);
    calls.push({ url, path, body, headers: init.headers });
    const route = Object.keys(routes).find(suffix => path.endsWith(suffix));
    if (!route) return new Response(JSON.stringify({ success: false, code: 'NOT_FOUND', msg: path }), { status: 404 });
    const data = await routes[route](body, init.headers);
    return new Response(JSON.stringify({ success: true, code: '0', data }), { status: 200 });
  };
  return calls;
}

test('email login registers a pubKey, then a lock command is signed with it', async () => {
  let registeredPubKey = null;
  let sentCommand = null;
  const calls = fakeGateway({
    '/email-send-auth-code': () => null,
    '/email-code-in': body => {
      registeredPubKey = body.pubKey;
      return { token: 'access-1', refreshToken: 'refresh-1', cacToken: 'cac-1', userId: 'user-1' };
    },
    '/security-code/get-status': () => ({ retryQuantity: 5 }),
    '/security-code/check-code': () => ({ rcToken: 'rc-1' }),
    '/serial-no/get': () => {
      const key = nodeCrypto.createPublicKey({ key: Buffer.from(registeredPubKey.replace(/\n/g, ''), 'base64'), format: 'der', type: 'spki' });
      return nodeCrypto.publicEncrypt({ key, padding: nodeCrypto.constants.RSA_PKCS1_PADDING }, Buffer.from('SN-9')).toString('base64');
    },
    '/control/doors': body => {
      sentCommand = body;
      return { commandId: 'cmd-1' };
    },
  });

  let saved = null;
  const client = new DeepalClient({ country: 'NO', onSessionChange: s => { saved = s; } });
  await client.requestEmailCode('me@example.com');
  await client.loginWithEmailCode('me@example.com', ' 123456 ');
  assert.strictEqual(saved.accessToken, 'access-1');
  assert.ok(saved.privateKeyPem.includes('PRIVATE KEY'));
  assert.notStrictEqual(calls[0].body.email, 'me@example.com', 'email is RSA-encrypted');
  assert.strictEqual(calls[1].body.salesCountry, 'NO');

  client.controlPin = '000000';
  const commandId = await client.setLocked('car-1', true);
  assert.strictEqual(commandId, 'cmd-1');
  assert.strictEqual(sentCommand.open, false);
  assert.strictEqual(sentCommand.seriralNo, 'SN-9');
  assert.strictEqual(sentCommand.rcToken, 'rc-1');

  const verifyKey = nodeCrypto.createPublicKey({ key: Buffer.from(registeredPubKey.replace(/\n/g, ''), 'base64'), format: 'der', type: 'spki' });
  assert.ok(nodeCrypto.verify('sha256', Buffer.from(canonicalString(sentCommand)), verifyKey, Buffer.from(sentCommand.sign, 'base64')));
  const doorsCall = calls.find(call => call.path.endsWith('/control/doors'));
  assert.strictEqual(doorsCall.headers.authorization, 'access-1|cac-1');
  assert.strictEqual(doorsCall.headers['X-Tsp-User-Token'], 'access-1');
});

test('an auth rejection refreshes the session once and retries', async () => {
  let vehicleCalls = 0;
  global.fetch = async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/refresh-token')) {
      return new Response(JSON.stringify({ success: true, data: { token: 'access-2' } }));
    }
    vehicleCalls += 1;
    if (vehicleCalls === 1) return new Response(JSON.stringify({ success: false, code: 'APP_1_1_02_003', msg: 'kicked' }));
    return new Response(JSON.stringify({ success: true, data: { list: [{ carId: 7, vin: 'VIN', protocolType: 'MQTT' }] } }));
  };
  const client = new DeepalClient({ session: { accessToken: 'access-1', refreshToken: 'refresh-1' } });
  const vehicles = await client.getVehicles();
  assert.strictEqual(vehicles[0].carId, '7');
  assert.strictEqual(client.accessToken, 'access-2');
});

/** A plain-TCP fake of the CA broker that speaks just enough MQTT 5 for the S05 exchange. */
function startFakeBroker(secretKey, conditionParams, { onLogin = null } = {}) {
  const seen = { connect: null, connects: 0, publishes: [] };
  const server = net.createServer(socket => {
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        let length = 0;
        let multiplier = 1;
        let pos = 1;
        let byte;
        do {
          byte = buffer[pos++];
          length += (byte & 0x7f) * multiplier;
          multiplier *= 128;
        } while (byte & 0x80);
        if (buffer.length < pos + length) return;
        const first = buffer[0];
        const body = buffer.subarray(pos, pos + length);
        buffer = buffer.subarray(pos + length);
        handle(first, body);
      }
    });
    const publish = (topic, payload) => {
      const t = Buffer.from(topic);
      const p = Buffer.from(JSON.stringify(payload));
      const bodyLength = 2 + t.length + 1 + p.length;
      const header = bodyLength < 128 ? Buffer.from([0x30, bodyLength]) : Buffer.from([0x30, (bodyLength % 128) | 0x80, Math.floor(bodyLength / 128)]);
      socket.write(Buffer.concat([header, Buffer.from([t.length >> 8, t.length & 0xff]), t, Buffer.from([0]), p]));
    };
    function handle(first, body) {
      const type = first >> 4;
      if (type === 1) {
        seen.connect = body;
        seen.connects += 1;
        socket.write(Buffer.from([0x20, 0x03, 0x00, 0x00, 0x00]));
      } else if (type === 8) {
        socket.write(Buffer.from([0x90, 0x04, body[0], body[1], 0x00, 0x01]));
      } else if (type === 3) {
        const { topic, payload } = parsePublish(first, body);
        seen.publishes.push({ topic, payload });
        if (topic.endsWith('/client/loginout')) {
          publish('$vdp/DEV1/server/loginout', { r: payload.r, rs: [{ service_code: 'login', params: { secretKey } }] });
          if (onLogin) setTimeout(() => onLogin(publish, seen.connects), 50);
        } else if (topic.endsWith('/properties/get/req')) {
          const requested = aesCbcDecrypt(payload.sers, secretKey, payload.r);
          assert.strictEqual(requested[0].service_code, 'car_condition');
          const rs = aesCbcEncrypt([{ service_code: 'car_condition', params: conditionParams }], secretKey, payload.r);
          publish('$vdp/CAR9/properties/get/res', { r: payload.r, rs });
        }
      } else if (type === 14) {
        socket.end();
      }
    }
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen })));
}

const SECRET_KEY = 'abcdef0123456789';
const CONDITION_PARAMS = {
  lastUpdatedTime: '2026-10-20T08:00:00Z', soc: 71, remainedPowerMile: 300, totalOdometer: 5000, ChrgSts: 0,
  driverDoor: 0, passengerDoor: 0, leftRearDoor: 0, rightRearDoor: 0, trunk: 0, driverDoorLock: 0, vehicleTemperature: 19,
};

/** Start the fake broker and point the gateway and tls.connect at it. */
async function fakeS05(t, options) {
  const broker = await startFakeBroker(SECRET_KEY, CONDITION_PARAMS, options);
  const { server, port } = broker;
  t.after(() => server.close());

  // The fake broker is plain TCP; make tls.connect hand back a TCP socket.
  const originalConnect = tls.connect;
  tls.connect = ({ host, port: p }) => {
    const socket = net.connect(p, host);
    socket.once('connect', () => socket.emit('secureConnect'));
    return socket;
  };
  t.after(() => { tls.connect = originalConnect; });

  fakeGateway({
    '/getConnConf': body => {
      assert.strictEqual(body.carId, 'car-9');
      return {
        mqttConnectionInfos: [{
          clusterInfos: [{ brokerUrl: 'ssl://127.0.0.1', brokerPort: port, clientId: 'client-1', userName: 'user-1' }],
          topicInfos: [
            { msgType: 'loginout', pubTopics: ['$vdp/DEV1/client/loginout'], subTopics: ['$vdp/DEV1/server/loginout'] },
            { msgType: 'properties', pubTopics: ['$vdp/CAR9/properties/get/req'], subTopics: ['$vdp/CAR9/properties/get/res'] },
          ],
        }],
      };
    },
    '/getAuthTokenByUserId': body => {
      assert.strictEqual(body.userId, 'user-1');
      return { authToken: 'mqtt-password' };
    },
  });
  return broker;
}

test('S05 MQTT exchange: CA bootstrap, broker login, encrypted condition', async t => {
  const { seen } = await fakeS05(t);
  const client = new DeepalClient({ session: { accessToken: 'a', refreshToken: 'r', userId: 'user-1' } });
  const condition = await client.getMqttCondition('car-9');
  assert.strictEqual(condition.source, 'mqtt');
  assert.strictEqual(condition.socPercent, 71);
  assert.strictEqual(condition.rangeKm, 300);
  assert.strictEqual(condition.insideTemperatureC, 19);
  assert.strictEqual(condition.chargerConnected, false);
  assert.strictEqual(condition.locked, true);

  assert.ok(seen.connect.includes(Buffer.from('mqtt-password')), 'CA auth token is the MQTT password');
  assert.ok(seen.connect.includes(Buffer.from('client-1')));
  const login = seen.publishes.find(p => p.topic === '$vdp/DEV1/client/loginout').payload;
  assert.strictEqual(login.mt, 'loginout');
  assert.strictEqual(login.b.uid, 'user-1');
});

test('seat heating sends only the requested seats; off is switch 0 without a level', async () => {
  const sent = [];
  const { privateKeyPem, publicKey } = require('../lib/crypto').generateLoginKeypair();
  fakeGateway({
    '/serial-no/get': () => nodeCrypto.publicEncrypt(
      { key: nodeCrypto.createPublicKey(privateKeyPem), padding: nodeCrypto.constants.RSA_PKCS1_PADDING }, Buffer.from('SN'),
    ).toString('base64'),
    '/control/seats/heat': body => { sent.push(body); return { commandId: 'c1' }; },
    '/control/steering-wheel/heat': body => { sent.push(body); return { commandId: 'c2' }; },
  });
  const client = new DeepalClient({ session: { accessToken: 'a', refreshToken: 'r', privateKeyPem, publicKey } });

  await client.setSeatHeat('car-1', { driver: 2 });
  await client.setSeatHeat('car-1', { passenger: 0 });
  await client.setSeatHeat('car-1', { driver: 3, passenger: 1 });
  await client.setSteeringWheelHeat('car-1', true);
  const strip = ({ sign, seriralNo, vehicleId, ...rest }) => rest;
  assert.deepStrictEqual(sent.map(strip), [
    { command: 'seats_heat', masterSwitch: 1, masterLevel: 2 },
    { command: 'seats_heat', copilotSwitch: 0 },
    { command: 'seats_heat', masterSwitch: 1, masterLevel: 3, copilotSwitch: 1, copilotLevel: 1 },
    { command: 'steering_wheel_heating', open: true },
  ]);
  assert.ok(sent.every(body => body.sign && body.seriralNo === 'SN' && body.vehicleId === 'car-1' && !('rcToken' in body)));
});

test('the live listener passes on events and merges reports, and yields to a poll', async t => {
  const { seen } = await fakeS05(t, {
    onLogin: (publish, connects) => {
      if (connects !== 2) return; // the first session is the poll, the second the listener
      publish('$vdp/DEV1/DEV1/server/event', { mt: 'event', sers: [{ service_code: 'cabin_alert', params: { level: 1, vin: 'SECRET' } }] });
      const r = 'CAR9_1';
      publish('$vdp/CAR9/properties/report', { r, rs: aesCbcEncrypt([{ service_code: 'car_condition', params: { soc: 64 } }], SECRET_KEY, r) });
    },
  });
  const client = new DeepalClient({ session: { accessToken: 'a', refreshToken: 'r', userId: 'user-1' } });
  await client.getMqttCondition('car-9');

  const messages = [];
  const states = [];
  let gotBoth;
  const both = new Promise(resolve => { gotBoth = resolve; });
  const stop = client.startListener('car-9', {
    onMessage: message => {
      messages.push(message);
      if (messages.length === 2) gotBoth();
    },
    onState: state => states.push(state),
  });
  t.after(stop);
  await both;

  const event = messages.find(m => m.topic.endsWith('/server/event'));
  assert.strictEqual(event.services[0].service_code, 'cabin_alert');
  assert.strictEqual(event.condition, null);
  const report = messages.find(m => m.topic.endsWith('/properties/report'));
  assert.deepStrictEqual(report.params, { soc: 64 });
  assert.deepStrictEqual(report.newKeys, []);
  assert.strictEqual(report.condition.socPercent, 64);
  assert.strictEqual(report.condition.rangeKm, 300, 'values from the full read are kept');
  assert.ok(client.isListening('car-9'));
  assert.strictEqual(client.getLiveCondition('car-9').socPercent, 64);

  // A poll takes the session over; the listener reconnects after it.
  await client.getMqttCondition('car-9');
  for (let i = 0; i < 50 && !(seen.connects >= 4 && client.isListening('car-9')); i++) await new Promise(r => setTimeout(r, 100));
  assert.ok(seen.connects >= 4, `listener reconnected (connects: ${seen.connects})`);
  assert.ok(client.isListening('car-9'));
  assert.deepStrictEqual(states.slice(0, 2), ['connected', 'disconnected']);

  stop();
  assert.strictEqual(client.isListening('car-9'), false);
});

test('CONNACK server keep alive is read from the properties', () => {
  // flags, reason, properties length 6: receive maximum (0x21, 2 bytes), server keep alive (0x13) = 30
  assert.strictEqual(connackKeepalive(Buffer.from([0, 0, 6, 0x21, 0, 10, 0x13, 0, 30])), 30);
  assert.strictEqual(connackKeepalive(Buffer.from([0, 0, 0])), null);
});

test('overlapping commands fetch their serial number one at a time', async () => {
  const { privateKeyPem, publicKey } = require('../lib/crypto').generateLoginKeypair();
  const order = [];
  let serial = 0;
  fakeGateway({
    '/serial-no/get': async () => {
      serial += 1;
      order.push(`serial-${serial}`);
      await new Promise(resolve => setTimeout(resolve, 20));
      return nodeCrypto.publicEncrypt(
        { key: nodeCrypto.createPublicKey(privateKeyPem), padding: nodeCrypto.constants.RSA_PKCS1_PADDING }, Buffer.from(`SN${serial}`),
      ).toString('base64');
    },
    '/control/seats/heat': body => { order.push(`seat-${body.seriralNo}`); return { commandId: 'c1' }; },
    '/control/steering-wheel/heat': body => { order.push(`wheel-${body.seriralNo}`); return { commandId: 'c2' }; },
  });
  const client = new DeepalClient({ session: { accessToken: 'a', refreshToken: 'r', privateKeyPem, publicKey } });
  await Promise.all([client.setSeatHeat('car-1', { driver: 3 }), client.setSteeringWheelHeat('car-1', true)]);
  assert.deepStrictEqual(order, ['serial-1', 'seat-SN1', 'serial-2', 'wheel-SN2']);
});
