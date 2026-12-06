import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const loaded = new Map();
function source(relative) {
  const filename = path.resolve(root, relative);
  if (loaded.has(filename)) return loaded.get(filename).exports;
  const module = { exports: {} };
  loaded.set(filename, module);
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    target: ts.ScriptTarget.ES2021, module: ts.ModuleKind.CommonJS, experimentalDecorators: true,
    emitDecoratorMetadata: true, esModuleInterop: true, useDefineForClassFields: false,
  }, fileName: filename }).outputText;
  const localRequire = specifier => {
    if (specifier.startsWith('.')) {
      const target = path.resolve(path.dirname(filename), specifier.replace(/\.js$/, '.ts'));
      if (existsSync(target)) return source(path.relative(root, target));
    }
    return require(specifier);
  };
  vm.runInThisContext(Module.wrap(compiled), { filename })(module.exports, localRequire, module, filename, path.dirname(filename));
  return module.exports;
}
const { ReaderUstadService, USTAD_LIMITS, createUstadRequestGuard, ustadTransportAddress } = source('server/ustad/reader_ustad.service.ts');
const { ReaderUstadAudioService } = source('server/ustad/reader_ustad_audio.service.ts');
const { ReaderUstadLink: Link } = source('server/entities/reader_ustad_link.entity.ts');
const { ReaderUstadAssignment: Assignment } = source('server/entities/reader_ustad_assignment.entity.ts');
const { ReaderUstadSubmission: Submission } = source('server/entities/reader_ustad_submission.entity.ts');
const { AppUser } = source('server/entities/app_user.entity.ts');
const { Edition } = source('server/entities/edition.entity.ts');
const { ReaderAccountService } = source('server/users/reader-account.service.ts');
const { detectUstadContainer, normalizeUstadMime } = source('server/ustad/reader_ustad_private_storage.ts');
const clone = value => structuredClone(value);
const teacher = { userId: 1 }, student = { userId: 2 }, stranger = { userId: 3 };
const hex = number => number.toString(16).padStart(32, '0');
const status = code => error => error?.statusCode === code;
const deferred = () => { let resolve; const promise = new Promise(done => resolve = done); return { promise, resolve }; };

function matches(row, where) {
  if (!where) return true;
  if (Array.isArray(where)) return where.some(item => matches(row, item));
  return Object.entries(where).every(([key, expected]) => {
    const value = row[key];
    if (expected && typeof expected === 'object' && expected._type) {
      const actual = expected.value;
      if (expected._type === 'in') return actual.includes(value);
      if (expected._type === 'not') return value !== actual;
      if (expected._type === 'moreThan') return value > actual;
      if (expected._type === 'lessThanOrEqual') return value != null && value <= actual;
      throw new Error('Unsupported fake operator');
    }
    return value === expected;
  });
}
function ordered(rows, order = {}) {
  return [...rows].sort((left, right) => {
    for (const [key, direction] of Object.entries(order)) {
      if (left[key] < right[key]) return direction === 'DESC' ? 1 : -1;
      if (left[key] > right[key]) return direction === 'DESC' ? -1 : 1;
    }
    return 0;
  });
}
function database() {
  const tables = new Map([[AppUser, [1, 2, 3].map(id => ({ id, active: true }))], [Edition, [{ id: 1, key: '16_line' }]], [Link, []], [Assignment, []], [Submission, []]]);
  const locks = new Map(), runners = [];
  let serial = Promise.resolve();
  const data = { tables, locks, runners, beforeCommit: undefined, failCommit: false };
  const manager = tableMap => ({ queryRunner: { isTransactionActive: tableMap !== tables }, getRepository: entity => repo(entity, tableMap) });
  function repo(entity, tableMap = tables) {
    const rows = () => tableMap.get(entity);
    const select = (options = {}) => ordered(rows().filter(row => matches(row, options.where)), options.order);
    return {
      create: clone,
      async find(options = {}) { const values = select(options); return clone(values.slice(options.skip ?? 0, options.take === undefined ? undefined : (options.skip ?? 0) + options.take)); },
      async findAndCount(options = {}) { return [await this.find(options), select(options).length]; },
      async findOne(options) { return clone(select(options)[0] ?? null); },
      async count(options = {}) { return select(options).length; },
      async sum(field, where) { return rows().filter(row => matches(row, where)).reduce((total, row) => total + Number(row[field]), 0); },
      async save(value) {
        const duplicate = rows().some(row => row.id !== value.id && (entity === Submission && row.studentId === value.studentId && row.clientUploadId === value.clientUploadId || entity === Assignment && row.linkId === value.linkId && row.clientRequestId === value.clientRequestId));
        if (duplicate) throw Object.assign(new Error('duplicate'), { code: 'ER_DUP_ENTRY' });
        const found = rows().findIndex(row => row.id === value.id);
        if (found < 0) rows().push(clone(value)); else rows()[found] = clone(value);
        return clone(value);
      },
      async update(where, values) { let affected = 0; for (const row of rows()) if (matches(row, where)) { Object.assign(row, clone(values)); affected++; } return { affected }; },
      createQueryBuilder() {
        const params = {}, order = {}; let skip = 0, take;
        const query = {
          innerJoin() { return this; }, select() { return this; }, addSelect() { return this; }, groupBy() { return this; },
          where(_sql, values) { Object.assign(params, values); return this; }, andWhere(_sql, values) { Object.assign(params, values); return this; },
          orderBy(field, direction) { order[field.split('.').at(-1)] = direction; return this; }, addOrderBy(field, direction) { return this.orderBy(field, direction); },
          skip(value) { skip = value; return this; }, take(value) { take = value; return this; },
          filtered() {
            return ordered(rows().filter(row => {
              if (entity === Assignment) {
                const link = tableMap.get(Link).find(link => link.id === row.linkId);
                return link && (link.studentId === params.actor || link.teacherId === params.actor && link.status === 'active') && (!params.linkId || row.linkId === params.linkId);
              }
              if (params.ids) return params.ids.includes(row.assignmentId) && row.state === params.state && row.expiresAt > params.now;
              const link = tableMap.get(Link).find(link => link.id === row.linkId);
              const assignment = tableMap.get(Assignment).find(assignment => assignment.id === row.assignmentId);
              return link && assignment && assignment.linkId === link.id && (!params.assignmentId || row.assignmentId === params.assignmentId) &&
                (row.studentId === params.actor && link.studentId === params.actor && row.state !== 'deleted' || link.teacherId === params.actor && link.status === 'active' && row.state === 'ready' && row.expiresAt > params.now);
            }), order);
          },
          async getManyAndCount() { const values = this.filtered(); return [clone(values.slice(skip, take === undefined ? undefined : skip + take)), values.length]; },
          async getRawMany() { const counts = new Map(); for (const row of this.filtered()) counts.set(row.assignmentId, (counts.get(row.assignmentId) ?? 0) + 1); return [...counts].map(([assignmentId, total]) => ({ assignmentId, total: String(total) })); },
        };
        return query;
      },
    };
  }
  data.manager = manager(tables);
  data.getRepository = entity => repo(entity);
  data.transaction = run => {
    const operation = serial.then(async () => {
      const snapshot = new Map([...tables].map(([entity, rows]) => [entity, clone(rows)]));
      const result = await run(manager(snapshot));
      if (data.beforeCommit) await data.beforeCommit();
      if (data.failCommit) { data.failCommit = false; throw new Error('Commit failed'); }
      for (const [entity, rows] of snapshot) tables.set(entity, rows);
      return result;
    });
    serial = operation.catch(() => {});
    return operation;
  };
  data.createQueryRunner = () => {
    const runner = { manager: data.manager, released: false, failRelease: false, destroyed: false,
      databaseConnection: { destroy() { runner.destroyed = true; for (const [name, owner] of locks) if (owner === runner) locks.delete(name); } },
      async connect() {},
      async query(sql, [name]) {
        if (sql.includes('GET_LOCK')) { if (locks.has(name) && locks.get(name) !== runner) return [{ acquired: 0 }]; locks.set(name, runner); return [{ acquired: 1 }]; }
        if (sql.includes('RELEASE_LOCK')) { if (runner.failRelease) throw new Error('Release failed'); if (locks.get(name) === runner) locks.delete(name); return [{ released: 1 }]; }
        throw new Error('Unexpected fake SQL');
      },
      async release() { assert(![...locks.values()].includes(runner), 'A pooled connection must not retain an advisory lock'); runner.released = true; },
    };
    runners.push(runner); return runner;
  };
  return data;
}
function fixture() {
  const data = database(); let now = Date.parse('2026-11-13T12:00:00Z');
  const lessons = new ReaderUstadService(data, () => new Date(now));
  const files = new Map(); let prepareCalls = 0;
  const storage = {
    async prepare(key) { prepareCalls++; files.set(key, { bytes: 20, mimeType: 'audio/mp4', sha256: 'a'.repeat(64), ready: false }); return `/private/${key}`; },
    async inspect(key) { const item = files.get(key); if (!item) throw new Error('Missing temporary recording'); return clone(item); },
    async promote(key) { files.get(key).ready = true; },
    async remove(key) { files.delete(key); },
    async audioPath(key, bytes) { const file = files.get(key); if (!file?.ready || file.bytes !== bytes) throw new Error('Missing recording'); return `/private/${key}`; },
  };
  const audio = new ReaderUstadAudioService(lessons, storage);
  return { data, lessons, audio, storage, files, get prepareCalls() { return prepareCalls; }, advance(ms) { now += ms; } };
}
async function setup(f = fixture()) {
  const invite = await f.lessons.createInvite(teacher, { teacherName: 'Ustad' });
  const accepted = await f.lessons.acceptInvite(student, { code: invite.invite.code, studentName: 'Student', consent: true });
  const body = { clientRequestId: hex(1), kind: 'sabaq', editionKey: '16_lines', startPage: 2, endPage: 3, title: 'Lesson', instructions: 'Read carefully', dueAt: null };
  const created = await f.lessons.createAssignment(teacher, accepted.link.id, body);
  return Object.assign(f, { invite, link: accepted.link, assignment: created.assignment, assignmentBody: body });
}
async function upload(f, id = hex(10)) {
  const lease = await f.audio.reserve(student, f.assignment.id, { clientUploadId: id, durationMillis: '1000' }, 'audio/mp4');
  const receipt = await f.audio.finish(lease, async () => student);
  await f.audio.release(lease);
  return { lease, receipt };
}

test('feature authorization uses registered owner credentials and returns only stable user ID', async () => {
  const token = 'A'.repeat(43);
  const account = { version: 1, passwordHash: '$2b$12$' + 'A'.repeat(53), recoveryHash: 'b'.repeat(64), salt: 'B'.repeat(43) };
  const rows = [{ id: 7, deviceId: 'reader-device', active: true, email: 'student@example.test', syncPayloadJson: JSON.stringify({ privateNote: 'never shared', __readerSyncAuth: { version: 1, tokenHash: createHash('sha256').update(token).digest('hex'), account } }) }];
  const service = new ReaderAccountService({ async find() { return clone(rows); } }, async (_id, run) => run(), () => {}, { secret: 's'.repeat(32) });
  assert.deepEqual(await service.authorizeFeature('reader-device', token), { userId: 7 });
  await assert.rejects(service.authorizeFeature('reader-device', 'C'.repeat(43)), status(401));
  const original = rows[0].syncPayloadJson;
  rows[0].syncPayloadJson = JSON.stringify({ __readerSyncAuth: { version: 1, tokenHash: createHash('sha256').update(token).digest('hex') } });
  await assert.rejects(service.authorizeFeature('reader-device', token), status(403));
  rows[0].syncPayloadJson = original; rows[0].active = false;
  await assert.rejects(service.authorizeFeature('reader-device', token), status(401));
});

test('private invitations need separate student, explicit consent and one authenticated acceptance', async () => {
  const f = fixture();
  const created = await f.lessons.createInvite(teacher, { teacherName: 'Teacher' });
  assert.equal(created.invite.code.length, 43);
  assert(!JSON.stringify(f.data.tables.get(Link)).includes(created.invite.code));
  await assert.rejects(f.lessons.previewInvite(teacher, { code: created.invite.code }), status(403));
  await assert.rejects(f.lessons.acceptInvite(student, { code: created.invite.code, studentName: 'S', consent: false }), status(400));
  const accepted = await f.lessons.acceptInvite(student, { code: created.invite.code, studentName: 'S', consent: true });
  assert.equal(accepted.link.role, 'student'); assert(!('token' in accepted));
  assert.equal((await f.lessons.acceptInvite(student, { code: created.invite.code, studentName: 'S', consent: true })).link.id, accepted.link.id);
  await assert.rejects(f.lessons.acceptInvite(stranger, { code: created.invite.code, studentName: 'Other', consent: true }), status(409));
  const expired = await f.lessons.createInvite(teacher, { teacherName: 'Teacher' });
  f.advance(86400001);
  await assert.rejects(f.lessons.previewInvite(student, { code: expired.invite.code }), status(404));
});

test('only linked teacher assigns, request IDs are idempotent and Quran content is unchanged', async () => {
  const f = await setup(); const editions = clone(f.data.tables.get(Edition));
  assert.equal((await f.lessons.createAssignment(teacher, f.link.id, f.assignmentBody)).assignment.id, f.assignment.id);
  await assert.rejects(f.lessons.createAssignment(teacher, f.link.id, { ...f.assignmentBody, title: 'Changed' }), status(409));
  await assert.rejects(f.lessons.createAssignment(student, f.link.id, f.assignmentBody), status(403));
  await assert.rejects(f.lessons.createAssignment(stranger, f.link.id, f.assignmentBody), status(404));
  await assert.rejects(f.lessons.createAssignment(teacher, f.link.id, { ...f.assignmentBody, newApiField: true }), status(400));
  assert.equal(f.assignment.editionKey, '16_lines'); assert.deepEqual(f.data.tables.get(Edition), editions);
});

test('pending invitations cannot push a near-cap teacher over 50 active lessons, including concurrent acceptances', async () => {
  const f = fixture();
  for (let index = 0; index < 49; index++) f.data.tables.get(Link).push({ id: hex(10000 + index), teacherId: 1, studentId: 100 + index,
    teacherName: 'Ustad', studentName: 'Student', inviteHash: String(index).padStart(64, '0'), status: 'active', createdAt: f.lessons.now(), expiresAt: f.lessons.now(), acceptedAt: f.lessons.now(), revokedAt: null });
  const first = await f.lessons.createInvite(teacher, { teacherName: 'Ustad' });
  const second = await f.lessons.createInvite(teacher, { teacherName: 'Ustad' });
  const result = await Promise.allSettled([
    f.lessons.acceptInvite(student, { code: first.invite.code, studentName: 'Student', consent: true }),
    f.lessons.acceptInvite(stranger, { code: second.invite.code, studentName: 'Other', consent: true }),
  ]);
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(result.find(item => item.status === 'rejected').reason.statusCode, 429);
  assert.equal(f.data.tables.get(Link).filter(link => link.teacherId === 1 && link.status === 'active').length, 50);
  await assert.rejects(f.lessons.createInvite(teacher, { teacherName: 'Ustad' }), status(429));
});

test('explicit upload uses actual bytes and authenticated private playback, feedback and student delete', async () => {
  const f = await setup(); const { receipt, lease } = await upload(f);
  assert.equal(receipt.submission.bytes, 20); assert.equal(receipt.submission.durationVerified, false);
  assert.equal(receipt.submission.clientUploadId, hex(10));
  assert.equal((await f.lessons.links(student)).usageBytes, 20);
  assert((await f.audio.audio(teacher, receipt.submission.id)).path.startsWith('/private/'));
  await assert.rejects(f.audio.audio(stranger, receipt.submission.id), status(404));
  await assert.rejects(f.lessons.feedback(student, receipt.submission.id, { status: 'complete', note: '' }), status(403));
  assert.equal((await f.lessons.feedback(teacher, receipt.submission.id, { status: 'repeat', note: 'Repeat the last line' })).submission.feedbackStatus, 'repeat');
  await assert.rejects(f.lessons.deleteSubmission(teacher, receipt.submission.id), status(403));
  await f.lessons.deleteSubmission(student, receipt.submission.id); await f.audio.cleanup(true);
  assert(!f.files.has(lease.tempKey)); assert.equal((await f.lessons.links(student)).usageBytes, 0);
  await assert.rejects(f.audio.audio(student, receipt.submission.id), status(404));
  assert.equal(f.data.locks.size, 0);
});

test('same upload retries acknowledge exact audio; mismatched audio never overwrites original', async () => {
  const f = await setup(); const original = await upload(f);
  const retry = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(10), durationMillis: '1000' }, 'audio/mp4');
  assert.equal((await f.audio.finish(retry, async () => student)).submission.id, original.receipt.submission.id);
  await f.audio.release(retry);
  const conflict = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(10), durationMillis: '1000' }, 'audio/mp4');
  f.files.get(conflict.tempKey).sha256 = 'b'.repeat(64);
  await assert.rejects(f.audio.finish(conflict, async () => student), status(409));
  await f.audio.release(conflict);
  assert(f.files.has(original.lease.tempKey)); assert.equal(f.data.tables.get(Submission).length, 1);
});

test('quota reservations and advisory locks prevent concurrent bypass, abort and failures release them', async () => {
  const f = await setup();
  const lease = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(20), durationMillis: '1000' }, 'audio/mp4');
  assert.equal((await f.lessons.links(student)).usageBytes, USTAD_LIMITS.maxClipBytes);
  await assert.rejects(f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(21), durationMillis: '1000' }, 'audio/mp4'), status(409));
  await f.audio.release(lease); assert.equal(f.data.locks.size, 0); assert.equal((await f.lessons.links(student)).usageBytes, 0);
  const row = clone(f.data.tables.get(Submission)[0]); row.id = hex(300); row.clientUploadId = hex(301); row.state = 'ready'; row.bytes = 96 * 1024 * 1024;
  f.data.tables.get(Submission).push(row);
  await assert.rejects(f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(22), durationMillis: '1000' }, 'audio/mp4'), status(413));
  assert.equal(f.data.locks.size, 0);
  await assert.rejects(f.audio.reserve(stranger, f.assignment.id, { clientUploadId: hex(23), durationMillis: '1000' }, 'audio/mp4'), status(404));
  assert.equal(f.prepareCalls, 1);
});

test('revocation immediately blocks teacher and pending sends while student retains withdrawal access', async () => {
  const f = await setup(); const original = await upload(f);
  const pending = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(30), durationMillis: '1000' }, 'audio/mp4');
  await f.lessons.revoke(student, f.link.id);
  await assert.rejects(f.audio.audio(teacher, original.receipt.submission.id), status(403));
  await assert.rejects(f.audio.finish(pending, async () => student), status(403));
  await f.audio.release(pending);
  assert((await f.audio.audio(student, original.receipt.submission.id)).bytes === 20);
  await f.lessons.deleteLinkData(student, f.link.id); await f.audio.cleanup(true);
  assert.equal(f.files.size, 0); assert.equal(f.data.locks.size, 0);
});

test('expired clips cannot play before cleanup; stale reservations and replay files are reclaimed', async () => {
  const f = await setup(); const original = await upload(f);
  const pending = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(40), durationMillis: '1000' }, 'audio/mp4');
  await pending.runner.query('SELECT RELEASE_LOCK(?) AS released', ['quran-ustad-student-2']); await pending.runner.release();
  f.audio.leases.delete(pending);
  f.advance(16 * 60000); await f.audio.cleanup(true);
  assert(!f.files.has(pending.tempKey)); assert(f.files.has(original.lease.tempKey));
  const row = f.data.tables.get(Submission).find(row => row.id === original.receipt.submission.id);
  row.pendingStorageKey = hex(999); row.pendingAt = new Date(f.lessons.now().getTime() - 16 * 60000); f.files.set(hex(999), { bytes: 20 });
  await f.audio.cleanup(true); assert(!f.files.has(hex(999))); assert(f.files.has(original.lease.tempKey));
  f.advance(31 * 86400000);
  await assert.rejects(f.audio.audio(student, original.receipt.submission.id), status(404));
  await f.audio.cleanup(true); assert.equal(f.files.size, 0); assert.equal(f.data.locks.size, 0);
});

test('release during finalization waits for commit and keeps a successfully committed clip', async () => {
  const f = await setup(); const lease = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(50), durationMillis: '1000' }, 'audio/mp4');
  const entered = deferred(), commit = deferred();
  f.data.beforeCommit = async () => { entered.resolve(); await commit.promise; };
  const finishing = f.audio.finish(lease, async () => student); await entered.promise;
  const releasing = f.audio.release(lease);
  assert.equal(f.data.tables.get(Submission)[0].state, 'uploading'); assert(f.files.has(lease.tempKey));
  commit.resolve(); const result = await finishing; await releasing;
  assert.equal(result.submission.deleted, false); assert.equal(f.data.tables.get(Submission)[0].state, 'ready');
  assert(f.files.get(lease.tempKey).ready); assert.equal(f.data.locks.size, 0);
});

test('failed finalization cleans its reservation and a failed lock release destroys the connection', async () => {
  const f = await setup();
  const lease = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(60), durationMillis: '1000' }, 'audio/mp4');
  f.data.failCommit = true;
  await assert.rejects(f.audio.finish(lease, async () => student), /Commit failed/);
  await f.audio.release(lease); assert(!f.files.has(lease.tempKey)); assert.equal(f.data.locks.size, 0);
  const second = await f.audio.reserve(student, f.assignment.id, { clientUploadId: hex(61), durationMillis: '1000' }, 'audio/mp4');
  second.runner.failRelease = true;
  await assert.rejects(f.audio.release(second), /Release failed/);
  assert(second.runner.destroyed); assert(second.runner.released); assert.equal(f.data.locks.size, 0);
});

test('pagination keeps older assignments and all owned retained clips reachable across revoked links', async () => {
  const f = await setup();
  const base = f.data.tables.get(Assignment)[0];
  for (let index = 2; index <= 125; index++) f.data.tables.get(Assignment).push({ ...clone(base), id: hex(index + 1000), clientRequestId: hex(index + 2000), title: `Lesson ${index}`, createdAt: new Date(base.createdAt.getTime() + index) });
  const first = await f.lessons.assignments(student, undefined, '1', '100');
  const second = await f.lessons.assignments(student, undefined, '2', '100');
  assert.equal(first.meta.totalItems, 125); assert.equal(second.assignments.length, 25); assert(second.assignments.some(row => row.id === f.assignment.id));
  const uploaded = await upload(f);
  const seed = clone(f.data.tables.get(Submission)[0]);
  for (let index = 1; index <= 45; index++) f.data.tables.get(Submission).push({ ...clone(seed), id: hex(index + 3000), clientUploadId: hex(index + 4000), createdAt: new Date(seed.createdAt.getTime() + index) });
  for (let index = 0; index < 30; index++) f.data.tables.get(Submission).push({ ...clone(seed), id: hex(index + 5000), clientUploadId: hex(index + 6000), state: 'deleted', createdAt: new Date(seed.createdAt.getTime() + 100 + index) });
  const previews = await f.lessons.assignments(student, f.link.id, '2', '100');
  const oldAssignment = previews.assignments.find(row => row.id === f.assignment.id);
  assert.equal(oldAssignment.submissions.length, 20); assert.equal(oldAssignment.hasMoreSubmissions, true);
  const clips = await f.lessons.submissions(student, f.assignment.id, '3', '20');
  assert.equal(clips.meta.totalItems, 46); assert.equal(clips.submissions.length, 6); assert(clips.submissions.some(row => row.id === uploaded.receipt.submission.id));
  await f.lessons.revoke(student, f.link.id);
  assert.equal((await f.lessons.submissions(teacher)).meta.totalItems, 0);
  assert.equal((await f.lessons.submissions(student, undefined, '1', '100')).meta.totalItems, 46);
  await f.lessons.deleteSubmission(student, uploaded.receipt.submission.id); await f.audio.cleanup(true);
  assert(!f.files.has(uploaded.lease.tempKey));
});

test('transport and stable account limits cannot be reset by spoofing forwarding headers or device IDs', async () => {
  assert.equal(ustadTransportAddress('203.0.113.1', '1.2.3.4'), '203.0.113.1');
  assert.equal(ustadTransportAddress('127.0.0.1', 'spoofed, 203.0.113.7'), '203.0.113.7');
  assert.equal(ustadTransportAddress('::1', 'invalid'), '::1');
  const guard = createUstadRequestGuard();
  for (let index = 0; index < 81; index++) {
    const headers = { authorization: 'Bearer ' + 'A'.repeat(43), 'x-reader-device-id': `device-${index}`, 'x-forwarded-for': `198.51.100.${index}` };
    let failure;
    guard({ method: 'GET', ip: headers['x-forwarded-for'], socket: { remoteAddress: '203.0.113.1' }, get: name => headers[name.toLowerCase()] }, { setHeader() {} }, error => failure = error);
    assert.equal(failure?.statusCode, index < 80 ? undefined : 429);
  }
  const f = fixture(); for (let index = 0; index < 40; index++) f.lessons.admitActor(student);
  assert.throws(() => f.lessons.admitActor(student), status(429)); f.advance(60001); f.lessons.admitActor(student);
});

test('container checks reject arbitrary files and table scripts never auto-synchronize or execute in tests', () => {
  assert.equal(normalizeUstadMime('audio/webm;codecs=opus'), 'audio/webm'); assert.equal(normalizeUstadMime('text/html'), null);
  assert.equal(detectUstadContainer(Buffer.from('<html>not audio</html>')), null);
  assert.equal(detectUstadContainer(Buffer.from('0000ftypM4A ')), 'audio/mp4');
  assert.equal(detectUstadContainer(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from('xxxxwebmxxxx')])), 'audio/webm');
  assert.equal(detectUstadContainer(Buffer.from('OggSxxxxOpusHead')), 'audio/ogg');
  const script = readFileSync(path.join(root, 'server/scripts/create-reader-ustad.ts'), 'utf8');
  assert(script.indexOf('synchronize: false') < script.indexOf('AppDataSource.initialize()'));
  assert.equal((script.match(/CREATE TABLE IF NOT EXISTS reader_ustad_/g) ?? []).length, 3);
  assert(!/\.synchronize\s*\(/.test(script)); assert(!/\b(?:ALTER|DROP|TRUNCATE)\s+TABLE\b/i.test(script));
  for (const entity of [Link, Assignment, Submission]) {
    const file = entity === Link ? 'link' : entity === Assignment ? 'assignment' : 'submission';
    assert(readFileSync(path.join(root, `server/entities/reader_ustad_${file}.entity.ts`), 'utf8').includes('synchronize: false'));
  }
});
