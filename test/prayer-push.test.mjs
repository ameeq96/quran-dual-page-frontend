import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, randomBytes } from 'node:crypto';
import * as webPush from 'web-push';
import { ReaderPushService } from '../server-dist/users/reader-push.service.js';
import { prayerEventsForDate, prayerEventsNear, prayerWallTime, validatePrayerSettings } from '../server-dist/users/prayer-times.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const keys = webPush.generateVAPIDKeys();
const browserKey = createECDH('prime256v1'); browserKey.generateKeys();
function settings() {
  return {
    version: 1, enabled: true, language: 'en', location: { latitude: 24.8607, longitude: 67.0011, label: 'Karachi', zone: 'Asia/Karachi' },
    method: 'karachi', madhab: 'hanafi', highLatitudeRule: 'recommended', preReminderMinutes: 0, volume: 1, respectSilent: true,
    prayers: Object.fromEntries(['fajr', 'dhuhr', 'asr', 'maghrib', 'isha'].map(name => [name,
      { enabled: name === 'fajr', sound: 'azan', offsetMinutes: 0, manualMinutes: name === 'fajr' ? 360 : null, jamaatMinutes: null }])),
    customReminders: [],
  };
}
function fixture() {
  let now = new Date('2026-11-11T00:59:00Z');
  const token = randomBytes(32).toString('base64url');
  const deviceId = 'reader_' + randomBytes(24).toString('base64url').toLowerCase();
  const instanceId = randomBytes(24).toString('base64url');
  const users = [{ id: 1, deviceId, active: true, syncPayloadJson: JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: hash(token) } }) }];
  const rows = []; const sent = []; const daily = []; const queues = new Map(); let nextId = 1;
  let sender = async (subscription, payload, ttl) => sent.push({ subscription: clone(subscription), payload: JSON.parse(payload), ttl });
  const repo = {
    async find() { return clone(rows); },
    async findOne({ where }) { return clone(rows.find(row => row.key === where.key) ?? null); },
    create(value) { return clone(value); },
    async save(value) { value.id ??= nextId++; const index = rows.findIndex(row => row.id === value.id); if (index < 0) rows.push(clone(value)); else rows[index] = clone(value); return clone(value); },
    async delete({ id }) { const index = rows.findIndex(row => row.id === id); if (index >= 0) rows.splice(index, 1); },
    manager: { connection: { createQueryRunner() {
      let releaseLock;
      return { manager: { getRepository: () => repo }, async connect() {}, async release() {},
        async query(sql, args) {
          if (sql.includes('GET_LOCK')) { const before = queues.get(args[0]) ?? Promise.resolve(); const current = new Promise(resolve => releaseLock = resolve); queues.set(args[0], current); await before; return [{ acquired: 1 }]; }
          if (sql.includes('RELEASE_LOCK')) { releaseLock?.(); return [{ released: 1 }]; }
          throw new Error('Unexpected SQL');
        } };
    } } },
  };
  const userRepo = { async find({ where }) { return clone(users.filter(user => user.deviceId === where.deviceId)); } };
  const options = { ...keys, subject: 'mailto:quran@example.com', now: () => now,
    send: async (subscription, payload) => daily.push({ subscription, payload: JSON.parse(payload) }),
    sendPrayer: (...args) => sender(...args) };
  const service = new ReaderPushService(repo, userRepo, options);
  const subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/prayer-test', keys: {
    p256dh: browserKey.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
  const body = overrides => ({ deviceId, instanceId, subscription: clone(subscription), settings: settings(), language: 'en', ...overrides });
  return { service, repo, userRepo, options, token, deviceId, instanceId, users, rows, sent, daily, body,
    setTime: value => now = new Date(value), setSender: value => sender = value };
}
const status = code => error => error.statusCode === code;

test('prayer settings are bounded, typed and reject unknown or malformed calculation fields', () => {
  assert.deepEqual(validatePrayerSettings(settings()), settings());
  const mutations = [
    s => s.location.latitude = 91, s => s.location.longitude = Infinity, s => s.location.zone = 'Not/AZone',
    s => s.location.extra = true, s => s.enabled = 'true', s => s.method = 'other', s => s.madhab = 'none',
    s => s.highLatitudeRule = 'unknown', s => s.preReminderMinutes = '5', s => s.preReminderMinutes = 60,
    s => s.volume = 2, s => s.respectSilent = false, s => s.language = 'romanUrdu',
    s => s.prayers.fajr.offsetMinutes = -61, s => s.prayers.fajr.offsetMinutes = 1.5,
    s => s.prayers.fajr.manualMinutes = 1440, s => s.prayers.sunrise = s.prayers.fajr,
    s => s.customReminders = [{ id: 'bad:id', label: 'Test', minutes: 10, weekdays: [1], enabled: true, sound: 'tone' }],
    s => s.customReminders = Array.from({ length: 11 }, (_, i) => ({ id: `id${i}`, label: 'Test', minutes: 10, weekdays: [1], enabled: true, sound: 'tone' })),
    s => s.customReminders = [{ id: 'id', label: 'Test', minutes: 10, weekdays: [1, 1], enabled: true, sound: 'tone' }],
  ];
  for (const mutate of mutations) { const value = settings(); mutate(value); assert.throws(() => validatePrayerSettings(value), status(400)); }
});

test('manual overrides apply offsets and pre alerts; Jamaat is separate and Isha may cross midnight', () => {
  const value = settings(); value.preReminderMinutes = 10;
  Object.assign(value.prayers.fajr, { offsetMinutes: 15, jamaatMinutes: 390 });
  Object.assign(value.prayers.isha, { enabled: true, manualMinutes: 1430, offsetMinutes: 30, jamaatMinutes: 30 });
  const events = prayerEventsForDate(value, '2026-11-11');
  const at = id => new Date(events.find(event => event.id === `2026-11-11:${id}`).at).toISOString();
  assert.equal(at('fajr:adhan'), '2026-11-11T01:15:00.000Z');
  assert.equal(at('fajr:before'), '2026-11-11T01:05:00.000Z');
  assert.equal(at('fajr:jamaat'), '2026-11-11T01:30:00.000Z');
  assert.equal(at('isha:adhan'), '2026-11-11T19:20:00.000Z');
  assert.equal(at('isha:jamaat'), '2026-11-11T19:30:00.000Z');
  assert.ok(events.every(event => !['sunrise', 'dhuhr', 'asr', 'maghrib'].includes(event.prayer)));
  assert.ok(prayerEventsNear(value, Date.parse('2026-11-11T19:20:00Z')).some(event => event.id === '2026-11-11:isha:adhan'));
});

test('wall clocks use selected IANA zones, shift DST gaps, and choose the earlier overlap once', () => {
  const cases = [
    ['2026-03-08', 150, 'America/New_York', '2026-03-08T07:30:00.000Z'],
    ['2026-11-01', 90, 'America/New_York', '2026-11-01T05:30:00.000Z'],
    ['2026-03-29', 90, 'Europe/London', '2026-03-29T01:30:00.000Z'],
    ['2026-10-25', 90, 'Europe/London', '2026-10-25T00:30:00.000Z'],
    ['2026-11-11', 15, 'Asia/Tokyo', '2026-11-10T15:15:00.000Z'],
    ['2026-11-11', 15, 'Asia/Karachi', '2026-11-10T19:15:00.000Z'],
    ['2026-11-11', 15, 'Asia/Kathmandu', '2026-11-10T18:30:00.000Z'],
  ];
  for (const [date, minutes, zone, expected] of cases) assert.equal(new Date(prayerWallTime(date, minutes, zone)).toISOString(), expected);
});

test('custom alerts follow selected weekdays and disabled prayer gates all three prayer event kinds', () => {
  const value = settings(); value.enabled = true; value.preReminderMinutes = 5;
  value.prayers.fajr.enabled = false; value.prayers.fajr.jamaatMinutes = 400;
  value.customReminders = [{ id: 'revision', label: 'Custom reminder', minutes: 360, weekdays: [3], enabled: true, sound: 'silent' }];
  const events = prayerEventsForDate(value, '2026-11-11');
  assert.equal(events.length, 1); assert.equal(events[0].kind, 'custom'); assert.equal(events[0].silent, true);
  assert.equal(events[0].id, '2026-11-11:custom:revision');
  assert.equal(prayerEventsForDate(value, '2026-11-12').length, 0);
  value.enabled = false; assert.equal(prayerEventsForDate(value, '2026-11-11').length, 0);
});

test('recommended high-latitude policy matches seventh-night in both hemispheres', () => {
  for (const latitude of [-53, 53, -48, 48]) {
    const value = settings(); value.location.latitude = latitude; value.prayers.fajr.manualMinutes = null;
    const recommended = prayerEventsForDate(value, '2026-12-21');
    value.highLatitudeRule = 'seventhOfNight';
    assert.deepEqual(recommended, prayerEventsForDate(value, '2026-12-21'));
  }
});

test('prayer endpoints require valid VAPID, ownership, subscriptions and language values', async () => {
  const state = fixture();
  const unconfigured = new ReaderPushService(state.repo, state.userRepo, { publicKey: '', privateKey: '', subject: '' });
  assert.deepEqual(unconfigured.prayerConfiguration(), { success: true, configured: false, publicKey: null, prayerReminders: true });
  await assert.rejects(unconfigured.savePrayer(state.body(), state.token), status(503));
  await assert.rejects(state.service.savePrayer(state.body(), randomBytes(32).toString('base64url')), status(401));
  await assert.rejects(state.service.savePrayer(state.body({ language: ['en'] }), state.token), status(400));
  const bad = state.body(); bad.subscription.endpoint = 'https://127.0.0.1/private';
  await assert.rejects(state.service.savePrayer(bad, state.token), status(400));
  await state.service.savePrayer(state.body(), state.token);
  assert.ok(state.rows[0].key.startsWith('reader_prayer_push_secret_'));
  assert.ok(!state.rows[0].value.includes(state.token)); assert.ok(!state.rows[0].value.includes(keys.privateKey));
});

test('automatic push is once per event, stable across clock reversal and schedule resaves', async () => {
  const state = fixture(); await state.service.savePrayer(state.body(), state.token);
  await state.service.tickPrayer(); assert.equal(state.sent.length, 0);
  state.setTime('2026-11-11T01:00:00Z'); await state.service.tickPrayer();
  assert.equal(state.sent.length, 1); assert.equal(state.sent[0].payload.eventId, '2026-11-11:fajr:adhan');
  assert.equal(state.sent[0].payload.atUtcMs, Date.parse('2026-11-11T01:00:00Z'));
  assert.equal(state.sent[0].payload.instanceId, state.instanceId);
  assert.equal(state.sent[0].payload.expiresAt, state.sent[0].payload.atUtcMs + 120000);
  assert.match(state.sent[0].payload.tag, /^quran-prayer-[a-f0-9]{32}$/); assert.equal(state.sent[0].ttl, 90);
  state.setTime('2026-11-11T00:59:30Z'); await state.service.tickPrayer();
  state.setTime('2026-11-11T01:00:30Z'); await state.service.tickPrayer();
  const update = state.body(); update.settings.prayers.fajr.offsetMinutes = 1;
  await state.service.savePrayer(update, state.token);
  state.setTime('2026-11-11T01:01:00Z'); await state.service.tickPrayer();
  assert.equal(state.sent.length, 1);
});

test('schedules continue beyond a month without opening the app or uploading a new UTC queue', async () => {
  const state = fixture(); await state.service.savePrayer(state.body(), state.token);
  state.setTime('2026-12-15T01:00:00Z'); await state.service.tickPrayer();
  assert.equal(state.sent.length, 1); assert.equal(state.sent[0].payload.eventId, '2026-12-15:fajr:adhan');
});

test('enabling or resaving after a time never replays it, and stale alerts expire after 120 seconds', async () => {
  const state = fixture(); state.setTime('2026-11-11T01:00:10Z');
  await state.service.savePrayer(state.body(), state.token); await state.service.tickPrayer(); assert.equal(state.sent.length, 0);
  const stale = fixture(); await stale.service.savePrayer(stale.body(), stale.token);
  stale.setTime('2026-11-11T01:02:01Z'); await stale.service.tickPrayer(); assert.equal(stale.sent.length, 0);
  const late = fixture(); await late.service.savePrayer(late.body(), late.token);
  late.setTime('2026-11-11T01:01:45Z'); await late.service.tickPrayer();
  assert.equal(late.sent.length, 1); assert.equal(late.sent[0].ttl, 15);
});

test('transient provider errors retry only while the prayer event remains fresh', async () => {
  const state = fixture(); let attempts = 0;
  state.setSender(async () => { attempts++; if (attempts === 1) throw Object.assign(new Error('temporary'), { statusCode: 503 }); });
  await state.service.savePrayer(state.body(), state.token);
  state.setTime('2026-11-11T01:00:00Z'); await state.service.tickPrayer(); assert.equal(attempts, 1);
  state.setTime('2026-11-11T01:00:29Z'); await state.service.tickPrayer(); assert.equal(attempts, 1);
  state.setTime('2026-11-11T01:00:30Z'); await state.service.tickPrayer(); assert.equal(attempts, 2);
  await state.service.tickPrayer(); assert.equal(attempts, 2);
});

test('prayer removal and expired subscriptions do not change the daily-reading reminder', async () => {
  for (const code of [404, 410, null]) {
    const state = fixture();
    await state.service.save({ deviceId: state.deviceId, instanceId: state.instanceId, subscription: state.body().subscription,
      hour: 6, minute: 0, zone: 'Asia/Karachi', language: 'en' }, state.token);
    const reading = clone(state.rows[0]); await state.service.savePrayer(state.body(), state.token);
    if (code) { state.setSender(async () => { throw Object.assign(new Error('expired'), { statusCode: code }); }); state.setTime('2026-11-11T01:00:00Z'); await state.service.tickPrayer(); }
    else await state.service.removePrayer(state.body(), state.token);
    assert.deepEqual(state.rows, [reading]);
  }
});

test('separate browser installations and concurrent schedulers remain isolated and deduplicated', async () => {
  const state = fixture(); await state.service.savePrayer(state.body(), state.token);
  const second = new ReaderPushService(state.repo, state.userRepo, state.options);
  state.setTime('2026-11-11T01:00:00Z'); await Promise.all([state.service.tickPrayer(), second.tickPrayer()]); assert.equal(state.sent.length, 1);
  state.setTime('2026-11-12T00:59:00Z'); const other = state.body({ instanceId: randomBytes(24).toString('base64url') });
  await state.service.savePrayer(other, state.token);
  state.setTime('2026-11-12T01:00:00Z'); await state.service.tickPrayer(); assert.equal(state.sent.length, 3);
});

test('revoked credentials cannot update a new binding but can remove their old binding', async () => {
  const state = fixture(); await state.service.savePrayer(state.body(), state.token);
  const replacement = randomBytes(32).toString('base64url');
  state.users[0].syncPayloadJson = JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: hash(replacement) } });
  await assert.rejects(state.service.savePrayer(state.body(), state.token), status(401));
  await state.service.removePrayer(state.body(), state.token); assert.equal(state.rows.length, 0);
  await state.service.savePrayer(state.body(), replacement);
  await assert.rejects(state.service.removePrayer(state.body(), state.token), status(401));
  state.users[0].active = false; state.setTime('2026-11-11T01:00:00Z'); await state.service.tickPrayer(); assert.equal(state.rows.length, 0);
});

test('daily and prayer deliveries use independent channels and preserved daily payloads', async () => {
  const state = fixture();
  await state.service.save({ deviceId: state.deviceId, instanceId: state.instanceId, subscription: state.body().subscription,
    hour: 6, minute: 0, zone: 'Asia/Karachi', language: 'en' }, state.token);
  await state.service.savePrayer(state.body(), state.token);
  state.setTime('2026-11-11T01:00:00Z'); await state.service.tick();
  assert.equal(state.daily.length, 1); assert.equal(state.sent.length, 1);
  assert.deepEqual(state.daily[0].payload, { title: 'Time for Quran', body: 'Read a few pages and revisit your Hifz revision queue.', tag: 'quran-reading-2026-11-11' });
});
