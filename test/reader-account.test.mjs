import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { UsersService } from '../server-dist/users/users.service.js';
import { MemoryCacheService } from '../server-dist/common/cache/memory-cache.service.js';

const password = 'a-private-reader-password';
const clone = value => structuredClone(value);
const credential = () => randomBytes(32).toString('base64url');
const unauthorized = error => error?.statusCode === 401;

function fixture(secret = 'test-account-secret-with-at-least-32-bytes') {
  let time = Date.parse('2026-11-08T12:00:00Z');
  const records = [];
  const matches = (record, where) => Object.entries(where).every(([key, value]) => record[key] === value);
  const repo = {
    async find({ where }) { return records.filter(item => matches(item, where)).map(clone); },
    async findOne({ where }) { const found = records.find(item => matches(item, where)); return found ? clone(found) : null; },
    create(value) { return clone(value); },
    async save(value) {
      if (value.email && records.some(item => item.email === value.email && item.id !== value.id)) {
        throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
      }
      value.id ??= records.length + 1;
      const index = records.findIndex(item => item.id === value.id);
      if (index < 0) records.push(clone(value)); else records[index] = clone(value);
      return clone(value);
    },
    async update({ id }, changes) { Object.assign(records.find(item => item.id === id), changes); },
  };
  const queues = new Map();
  const lock = async (id, run) => {
    const previous = queues.get(id) ?? Promise.resolve();
    let release;
    const done = new Promise(resolve => release = resolve);
    queues.set(id, done);
    await previous;
    try { return await run(repo); }
    finally { release(); if (queues.get(id) === done) queues.delete(id); }
  };
  const service = new UsersService(repo, new MemoryCacheService(), { secret, now: () => time });
  service._withSyncLock = lock;
  const seed = async (deviceId = 'reader_' + randomBytes(24).toString('base64url').toLowerCase()) => {
    const token = credential();
    await service.pushSync({ deviceId, lastPageNumber: 17, payload: { deviceId, lastPageNumber: 17, settings: { editionId: '16_line' }, pageNotes: { 17: 'Private note' } } }, token);
    return { deviceId, token };
  };
  return { service, accounts: service.readerAccounts, records, repo, seed, advance: ms => time += ms };
}

test('anonymous sync stays compatible; account registration keeps the snapshot and rotates its token', async () => {
  const { service, accounts, seed } = fixture();
  const source = await seed();
  assert.deepEqual(await accounts.status(source.deviceId, source.token), { success: true, email: null, recoveryEnabled: false });
  const account = await accounts.register({ ...source, email: 'Reader@Example.com', password }, source.token);
  assert.equal(account.email, 'reader@example.com');
  assert.match(account.token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(account.token, source.token);
  await assert.rejects(service.pullSync(source.deviceId, source.token), unauthorized);
  const restored = await service.pullSync(account.deviceId, account.token);
  assert.equal(restored.payload.pageNotes['17'], 'Private note');
  assert.equal(restored.payload.lastPageNumber, 17);
  const login = await accounts.login({ email: 'READER@example.com', password });
  assert.equal(login.token, account.token);
});

test('ordinary pushes preserve account authentication and never disclose reserved auth fields', async () => {
  const { service, accounts, seed, records } = fixture();
  const source = await seed();
  const account = await accounts.register({ deviceId: source.deviceId, email: 'reader@example.com', password }, source.token);
  const { syncRevision } = await service.pullSync(account.deviceId, account.token);
  await service.pushSync({ deviceId: account.deviceId, baseRevision: syncRevision, payload: { settings: {}, lastPageNumber: 19 } }, account.token);
  assert.equal((await accounts.status(account.deviceId, account.token)).email, account.email);
  assert.equal((await accounts.login({ email: account.email, password })).token, account.token);
  const row = records[0];
  const saved = JSON.stringify(row);
  for (const secret of [password, account.token, account.recoveryKey, source.token]) assert.ok(!saved.includes(secret));
  const payload = (await service.pullSync(account.deviceId, account.token)).payload;
  assert.ok(!Object.hasOwn(payload, '__readerSyncAuth'));
  assert.ok(!JSON.stringify(await service.findSyncState(row.id)).includes('passwordHash'));
  assert.ok(!JSON.stringify(await service.toggleActive(row.id, true)).includes('recoveryHash'));
  await assert.rejects(service.pushSync({ deviceId: account.deviceId, payload: { settings: {}, __readerFutureSecret: {} } }, account.token), error => error.statusCode === 400);
});

test('pairing codes transfer anonymous identities once and expire after five minutes', async () => {
  const { accounts, seed, advance } = fixture();
  const source = await seed();
  const pairing = await accounts.createPairing({ deviceId: source.deviceId }, source.token);
  assert.match(pairing.code, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Date.parse(pairing.expiresAt), Date.parse('2026-11-08T12:05:00Z'));
  const linked = await accounts.redeemPairing({ code: pairing.code });
  assert.equal(linked.token, source.token);
  await assert.rejects(accounts.redeemPairing({ code: pairing.code }), unauthorized);
  const expired = await accounts.createPairing({ deviceId: source.deviceId }, source.token);
  advance(5 * 60_000);
  await assert.rejects(accounts.redeemPairing({ code: expired.code }), unauthorized);
});

test('concurrent pairing claims have exactly one winner', async () => {
  const { accounts, seed } = fixture();
  const source = await seed();
  const pairing = await accounts.createPairing({ deviceId: source.deviceId }, source.token);
  const claims = await Promise.allSettled([accounts.redeemPairing({ code: pairing.code }), accounts.redeemPairing({ code: pairing.code })]);
  assert.equal(claims.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(claims.filter(result => result.status === 'rejected' && unauthorized(result.reason)).length, 1);
});

test('new or cancelled pairing invalidates earlier codes without exposing the source bearer', async () => {
  const { accounts, seed } = fixture();
  const source = await seed();
  const old = await accounts.createPairing({ deviceId: source.deviceId }, source.token);
  const current = await accounts.createPairing({ deviceId: source.deviceId }, source.token);
  assert.ok(!JSON.stringify([...accounts.pairings.values()]).includes(source.token));
  assert.ok(!JSON.stringify([...accounts.pairings.keys()]).includes(current.code));
  await assert.rejects(accounts.redeemPairing({ code: old.code }), unauthorized);
  await assert.rejects(accounts.cancelPairing({ deviceId: source.deviceId }, credential()), unauthorized);
  await accounts.cancelPairing({ deviceId: source.deviceId }, source.token);
  await assert.rejects(accounts.redeemPairing({ code: current.code }), unauthorized);
});

test('recovery rotates password, bearer, recovery key and invalidates outstanding pairing', async () => {
  const { service, accounts, seed } = fixture();
  const source = await seed();
  const account = await accounts.register({ deviceId: source.deviceId, email: 'reader@example.com', password }, source.token);
  const pairing = await accounts.createPairing({ deviceId: source.deviceId }, account.token);
  const nextPassword = 'another-private-password';
  const recovered = await accounts.recover({ email: account.email, recoveryKey: account.recoveryKey, password: nextPassword });
  assert.notEqual(recovered.token, account.token);
  assert.notEqual(recovered.recoveryKey, account.recoveryKey);
  await assert.rejects(accounts.redeemPairing({ code: pairing.code }), unauthorized);
  await assert.rejects(service.pullSync(account.deviceId, account.token), unauthorized);
  await assert.rejects(accounts.login({ email: account.email, password }), unauthorized);
  await assert.rejects(accounts.recover({ email: account.email, recoveryKey: account.recoveryKey, password }), unauthorized);
  assert.equal((await accounts.login({ email: account.email, password: nextPassword })).token, recovered.token);
  assert.equal((await service.pullSync(recovered.deviceId, recovered.token)).payload.pageNotes['17'], 'Private note');
});

test('account registration cannot take an existing email or use another reader credential', async () => {
  const { accounts, seed } = fixture();
  const owner = await seed();
  await accounts.register({ deviceId: owner.deviceId, email: 'reader@example.com', password }, owner.token);
  const stranger = await seed();
  await assert.rejects(accounts.register({ deviceId: owner.deviceId, email: 'other@example.com', password }, stranger.token), unauthorized);
  await assert.rejects(accounts.register({ deviceId: stranger.deviceId, email: 'reader@example.com', password }, stranger.token), error => error.statusCode === 409);
  await assert.rejects(accounts.login({ email: 'nobody@example.com', password }), unauthorized);
});

test('inactive readers cannot log in, recover or redeem a pairing', async () => {
  const { accounts, seed, records } = fixture();
  const source = await seed();
  const account = await accounts.register({ deviceId: source.deviceId, email: 'reader@example.com', password }, source.token);
  const pairing = await accounts.createPairing({ deviceId: source.deviceId }, account.token);
  records[0].active = false;
  await assert.rejects(accounts.login({ email: account.email, password }), unauthorized);
  await assert.rejects(accounts.recover({ email: account.email, recoveryKey: account.recoveryKey, password }), unauthorized);
  await assert.rejects(accounts.redeemPairing({ code: pairing.code }), unauthorized);
});

test('accounts fail closed without a strong configured secret while anonymous sync remains available', async () => {
  const { service, accounts, seed } = fixture('short-secret');
  const source = await seed();
  assert.equal((await service.pullSync(source.deviceId, source.token)).found, true);
  await assert.rejects(accounts.status(source.deviceId, source.token), error => error.statusCode === 503);
  await assert.rejects(accounts.register({ deviceId: source.deviceId, email: 'reader@example.com', password }, source.token), error => error.statusCode === 503);
});

test('account credentials validate types, sizes and bcrypt byte limits before expensive operations', async () => {
  const { accounts } = fixture();
  for (const invalid of [null, [], 'request']) await assert.rejects(accounts.login(invalid), error => error.statusCode === 400);
  for (const invalid of ['', 'a'.repeat(255) + '@example.com', 'reader@example']) {
    await assert.rejects(accounts.login({ email: invalid, password }), error => error.statusCode === 400);
  }
  for (const invalid of ['short', 'ع'.repeat(37), 'a'.repeat(73), 123]) {
    await assert.rejects(accounts.login({ email: 'reader@example.com', password: invalid }), error => error.statusCode === 400);
  }
  for (const invalid of ['', 'x'.repeat(44), 123]) await assert.rejects(accounts.redeemPairing({ code: invalid }), unauthorized);
});

test('failed password attempts are bounded per account and window', async () => {
  const { accounts, advance } = fixture();
  for (let attempt = 0; attempt < 8; attempt++) {
    await assert.rejects(accounts.login({ email: 'nobody@example.com', password }), unauthorized);
  }
  await assert.rejects(accounts.login({ email: 'nobody@example.com', password }), error => error.statusCode === 429);
  advance(15 * 60_000);
  await assert.rejects(accounts.login({ email: 'nobody@example.com', password }), unauthorized);
});
