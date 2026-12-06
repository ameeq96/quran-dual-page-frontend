import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import * as webPush from 'web-push';
import { ReaderPushService } from '../server-dist/users/reader-push.service.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const copy = value => structuredClone(value);
const keys = webPush.generateVAPIDKeys();
const browserKey = createECDH('prime256v1');
browserKey.generateKeys();
const subscription = () => ({
  endpoint: 'https://fcm.googleapis.com/fcm/send/a-private-subscription',
  keys: { p256dh: browserKey.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
});

function fixture(options = {}) {
  let now = new Date('2026-11-08T11:59:00Z');
  const token = randomBytes(32).toString('base64url');
  const deviceId = 'reader_' + randomBytes(24).toString('base64url').toLowerCase();
  const instanceId = randomBytes(24).toString('base64url');
  const users = [{ id: 1, deviceId, active: true, syncPayloadJson: JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: hash(token) } }) }];
  const rows = [];
  const deliveries = [];
  const events = [];
  const lockQueues = new Map();
  const failures = { acquire: false, save: false };
  let send = async (target, message) => { deliveries.push({ subscription: copy(target), payload: JSON.parse(message) }); };
  const repo = {
    async find() { return copy(rows); },
    async findOne({ where }) { const row = rows.find(item => item.key === where.key); return row ? copy(row) : null; },
    create(value) { return copy(value); },
    async save(value) {
      if (failures.save) throw new Error('Synthetic database save failure');
      value.id ??= rows.length + 1;
      const index = rows.findIndex(item => item.id === value.id);
      if (index < 0) rows.push(copy(value)); else rows[index] = copy(value);
      return copy(value);
    },
    async delete({ id }) { const index = rows.findIndex(item => item.id === id); if (index >= 0) rows.splice(index, 1); },
    manager: { connection: { createQueryRunner() {
      let unlock;
      let lockName;
      return {
        manager: { getRepository: () => repo },
        async connect() { events.push('connect'); },
        async query(sql, parameters) {
          if (sql.includes('GET_LOCK')) {
            events.push('get-lock');
            if (failures.acquire) return [{ acquired: 0 }];
            lockName = parameters[0];
            const previous = lockQueues.get(lockName) ?? Promise.resolve();
            const current = new Promise(resolve => unlock = resolve);
            lockQueues.set(lockName, current);
            await previous;
            return [{ acquired: 1 }];
          }
          if (sql.includes('RELEASE_LOCK')) {
            events.push('release-lock');
            unlock?.();
            return [{ released: 1 }];
          }
          throw new Error('Unexpected SQL in fake repository');
        },
        async release() { events.push('release-connection'); },
      };
    } } },
  };
  const userRepo = { async find({ where }) { return copy(users.filter(user => user.deviceId === where.deviceId)); } };
  const config = { ...keys, subject: 'mailto:quran@example.com', now: () => now, send: (...args) => send(...args), ...options };
  const service = new ReaderPushService(repo, userRepo, config);
  const body = overrides => ({ deviceId, instanceId, subscription: subscription(), hour: 17, minute: 0, zone: 'Asia/Karachi', language: 'en', ...overrides });
  return {
    service, repo, userRepo, config, token, deviceId, instanceId, users, rows, deliveries, events, failures, body,
    setTime: value => now = new Date(value),
    setSender: value => send = value,
  };
}

test('background reminders fail closed without a valid matching VAPID key pair', async () => {
  const state = fixture({ publicKey: '', privateKey: '', subject: '' });
  assert.deepEqual(state.service.configuration(), { success: true, configured: false, publicKey: null });
  await assert.rejects(state.service.save(state.body(), state.token), error => error.statusCode === 503);
  await state.service.tick();
  assert.equal(state.deliveries.length, 0);
  const other = webPush.generateVAPIDKeys();
  assert.equal(fixture({ privateKey: other.privateKey }).service.configuration().configured, false);
  assert.equal(fixture({ publicKey: 'A'.repeat(87), privateKey: 'A'.repeat(43) }).service.configuration().configured, false);
  assert.equal(fixture({ subject: 'javascript:bad' }).service.configuration().configured, false);
});

test('bearer ownership and installation identity isolate reminder updates and deletion', async () => {
  const state = fixture();
  await assert.rejects(state.service.save(state.body(), randomBytes(32).toString('base64url')), error => error.statusCode === 401);
  await state.service.save(state.body(), state.token);
  const previous = copy(state.rows);
  await assert.rejects(state.service.remove(state.body(), randomBytes(32).toString('base64url')), error => error.statusCode === 401);
  assert.deepEqual(state.rows, previous);
  await state.service.remove(state.body({ instanceId: randomBytes(24).toString('base64url') }), state.token);
  assert.deepEqual(state.rows, previous);
  await state.service.remove(state.body(), state.token);
  assert.equal(state.rows.length, 0);
});

test('standalone local-only reminders bind the first credential even before any cloud snapshot', async () => {
  const state = fixture();
  state.users.length = 0;
  await state.service.save(state.body(), state.token);
  await assert.rejects(state.service.save(state.body(), randomBytes(32).toString('base64url')), error => error.statusCode === 401);
  state.setTime('2026-11-08T12:00:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 1);
});

test('invalid endpoints, SSRF destinations, browser keys and timezone requests are rejected', async () => {
  const state = fixture();
  for (const endpoint of [
    'http://fcm.googleapis.com/send', 'https://127.0.0.1/private', 'https://localhost/push',
    'https://fcm.googleapis.com.evil.example/push', 'https://user:password@fcm.googleapis.com/push',
    'https://fcm.googleapis.com:8443/push', 'https://fcm.googleapis.com/push#fragment',
  ]) {
    await assert.rejects(state.service.save(state.body({ subscription: { ...subscription(), endpoint } }), state.token), error => error.statusCode === 400);
  }
  for (const invalid of [null, [], {}, { endpoint: 'https://fcm.googleapis.com/push', keys: {} }]) {
    await assert.rejects(state.service.save(state.body({ subscription: invalid }), state.token), error => error.statusCode === 400);
  }
  const valid = subscription();
  for (const invalidKeys of [
    { ...valid.keys, p256dh: [valid.keys.p256dh] }, { ...valid.keys, auth: [valid.keys.auth] },
    { ...valid.keys, p256dh: 'A'.repeat(87) }, { ...valid.keys, auth: 'bad' },
  ]) {
    await assert.rejects(state.service.save(state.body({ subscription: { ...valid, keys: invalidKeys } }), state.token), error => error.statusCode === 400);
  }
  for (const zone of ['', 'Invalid/Timezone', ['Asia/Karachi'], 'a'.repeat(101)]) {
    await assert.rejects(state.service.save(state.body({ zone }), state.token), error => error.statusCode === 400);
  }
  for (const time of [{ hour: 24 }, { minute: -1 }, { hour: '17' }, { minute: 1.5 }]) {
    await assert.rejects(state.service.save(state.body(time), state.token), error => error.statusCode === 400);
  }
  assert.equal(state.rows.length, 0);
});

test('a direct scheduler tick delivers at the local daily time while the browser is closed and only once per day', async () => {
  const state = fixture();
  await state.service.save(state.body({ language: 'ar' }), state.token);
  await state.service.tick();
  assert.equal(state.deliveries.length, 0);
  state.setTime('2026-11-08T12:00:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.deliveries[0].payload.title, 'حان وقت القرآن');
  assert.equal(state.deliveries[0].payload.tag, 'quran-reading-2026-11-08');
  await state.service.tick();
  state.setTime('2026-11-08T18:00:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 1);
  state.setTime('2026-11-09T12:00:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 2);
});

test('enabling at or after the selected time begins tomorrow, including a year boundary', async () => {
  const state = fixture();
  state.setTime('2026-12-31T12:00:00Z');
  await state.service.save(state.body(), state.token);
  assert.equal(JSON.parse(state.rows[0].value).notBeforeDate, '2027-01-01');
  await state.service.tick();
  assert.equal(state.deliveries.length, 0);
  state.setTime('2027-01-01T11:59:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 0);
  state.setTime('2027-01-01T12:00:00Z');
  await state.service.tick();
  assert.equal(state.deliveries.length, 1);
});

test('transient provider failures retry after five minutes and successful retries remain once per day', async () => {
  const state = fixture();
  let attempts = 0;
  state.setSender(async () => { attempts++; if (attempts === 1) throw Object.assign(new Error('temporary'), { statusCode: 503 }); });
  await state.service.save(state.body(), state.token);
  state.setTime('2026-11-08T12:00:00Z');
  await state.service.tick();
  assert.equal(attempts, 1);
  assert.equal(JSON.parse(state.rows[0].value).lastSentDate, undefined);
  state.setTime('2026-11-08T12:04:59Z');
  await state.service.tick();
  assert.equal(attempts, 1);
  state.setTime('2026-11-08T12:05:00Z');
  await state.service.tick();
  assert.equal(attempts, 2);
  assert.equal(JSON.parse(state.rows[0].value).retryAfter, undefined);
  await state.service.tick();
  assert.equal(attempts, 2);
});

test('expired browser subscriptions are removed on 410 or 404', async () => {
  for (const statusCode of [410, 404]) {
    const state = fixture();
    state.setSender(async () => { throw Object.assign(new Error('subscription expired'), { statusCode }); });
    await state.service.save(state.body(), state.token);
    state.setTime('2026-11-08T12:00:00Z');
    await state.service.tick();
    assert.equal(state.rows.length, 0);
  }
});

test('credential rotation or disabling an owner removes the previous browser reminder before sending', async () => {
  for (const disabled of [false, true]) {
    const state = fixture();
    await state.service.save(state.body(), state.token);
    if (disabled) state.users[0].active = false;
    else state.users[0].syncPayloadJson = JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: hash(randomBytes(32).toString('base64url')) } });
    state.setTime('2026-11-08T12:00:00Z');
    await state.service.tick();
    assert.equal(state.rows.length, 0);
    assert.equal(state.deliveries.length, 0);
  }
});

test('a revoked bearer can remove its old installation binding but cannot save or delete a new credential binding', async () => {
  const state = fixture();
  const otherInstanceId = randomBytes(24).toString('base64url');
  await state.service.save(state.body(), state.token);
  await state.service.save(state.body({ instanceId: otherInstanceId }), state.token);
  const nextToken = randomBytes(32).toString('base64url');
  state.users[0].syncPayloadJson = JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: hash(nextToken) } });
  await assert.rejects(state.service.save(state.body(), state.token), error => error.statusCode === 401);
  assert.equal(state.rows.length, 2);
  await state.service.remove(state.body(), state.token);
  assert.equal(state.rows.length, 1);
  assert.equal(JSON.parse(state.rows[0].value).instanceId, otherInstanceId);
  await state.service.save(state.body({ instanceId: otherInstanceId }), nextToken);
  assert.equal(JSON.parse(state.rows[0].value).tokenHash, hash(nextToken));
  const newBinding = copy(state.rows);
  await assert.rejects(state.service.remove(state.body({ instanceId: otherInstanceId }), state.token), error => error.statusCode === 401);
  await assert.rejects(state.service.save(state.body({ instanceId: otherInstanceId }), state.token), error => error.statusCode === 401);
  assert.deepEqual(state.rows, newBinding);
});

test('language-only updates after the due time keep today eligible while changed reminder times start tomorrow', async () => {
  const state = fixture();
  await state.service.save(state.body(), state.token);
  assert.equal(JSON.parse(state.rows[0].value).notBeforeDate, '2026-11-08');
  state.setTime('2026-11-08T12:01:00Z');
  await state.service.save(state.body({ language: 'ar' }), state.token);
  assert.equal(JSON.parse(state.rows[0].value).notBeforeDate, '2026-11-08');
  await state.service.tick();
  assert.equal(state.deliveries.length, 1);
  assert.equal(state.deliveries[0].payload.title, 'حان وقت القرآن');
  const changedTime = fixture();
  await changedTime.service.save(changedTime.body(), changedTime.token);
  changedTime.setTime('2026-11-08T12:01:00Z');
  await changedTime.service.save(changedTime.body({ hour: 16, minute: 30 }), changedTime.token);
  assert.equal(JSON.parse(changedTime.rows[0].value).notBeforeDate, '2026-11-09');
  await changedTime.service.tick();
  assert.equal(changedTime.deliveries.length, 0);
  changedTime.setTime('2026-11-09T11:30:00Z');
  await changedTime.service.tick();
  assert.equal(changedTime.deliveries.length, 1);
});

test('two server schedulers serialize the same subscription and avoid duplicate delivery', async () => {
  const state = fixture();
  await state.service.save(state.body(), state.token);
  const other = new ReaderPushService(state.repo, state.userRepo, state.config);
  state.setTime('2026-11-08T12:00:00Z');
  await Promise.all([state.service.tick(), other.tick()]);
  assert.equal(state.deliveries.length, 1);
});

test('DB advisory locks and query connections are released after errors and failed acquisition', async () => {
  const state = fixture();
  state.failures.save = true;
  await assert.rejects(state.service.save(state.body(), state.token), /Synthetic database save failure/);
  assert.deepEqual(state.events, ['connect', 'get-lock', 'release-lock', 'release-connection']);
  state.events.length = 0;
  state.failures.acquire = true;
  await assert.rejects(state.service.save(state.body(), state.token), error => error.statusCode === 503);
  assert.deepEqual(state.events, ['connect', 'get-lock', 'release-connection']);
});

test('stored subscription metadata contains a token hash and no raw bearer or server private key', async () => {
  const state = fixture();
  await state.service.save(state.body(), state.token);
  const record = JSON.parse(state.rows[0].value);
  assert.equal(record.tokenHash, hash(state.token));
  const saved = JSON.stringify(state.rows);
  assert.ok(!saved.includes(state.token));
  assert.ok(!saved.includes(keys.privateKey));
  assert.ok(!Object.hasOwn(state.service.configuration(), 'privateKey'));
  assert.ok(state.rows[0].key.startsWith('reader_push_secret_'));
});
