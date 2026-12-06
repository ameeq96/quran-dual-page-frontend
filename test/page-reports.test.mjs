import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';
import { getMetadataArgsStorage } from 'typeorm';

const root = fileURLToPath(new URL('../', import.meta.url));
const modules = new Map();
function loadSource(file) {
  file = path.resolve(root, file);
  if (modules.has(file)) return modules.get(file).exports;
  const module = { exports: {} };
  modules.set(file, module);
  const result = ts.transpileModule(readFileSync(file, 'utf8'), {
    fileName: file,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2021,
      module: ts.ModuleKind.CommonJS,
      experimentalDecorators: true,
      emitDecoratorMetadata: true,
    },
  });
  assert.equal(result.diagnostics?.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  const require = name => {
    const local = name.startsWith('.') && name.endsWith('.js')
      ? path.resolve(path.dirname(file), name.slice(0, -3) + '.ts') : null;
    return local && existsSync(local) ? loadSource(local) : createRequire(file)(name);
  };
  const evaluate = new vm.Script('(function(require,module,exports){' + result.outputText + '\n})', { filename: file }).runInThisContext();
  evaluate(require, module, module.exports);
  return module.exports;
}

const { PageReportsService, createPageReportSubmissionGuard } = loadSource('server/page_reports/page_reports.service.ts');
const { PageReport } = loadSource('server/entities/page_report.entity.ts');
const clone = value => structuredClone(value);
const currentTime = new Date('2026-11-13T00:00:00.000Z');
const payload = {
  clientReportId: 'ab'.repeat(16), editionKey: '16_lines',
  pageNumber: 42, issueType: 'blurred', description: 'Page details',
};
const hasStatus = status => error => error?.statusCode === status;

function fixture() {
  const records = [];
  const writes = [];
  const repo = {
    async findOne({ where }) {
      const found = records.find(record => Object.entries(where).every(([key, value]) => record[key] === value));
      return found ? clone(found) : null;
    },
    create(value) { return clone(value); },
    async save(value) {
      if (records.some(record => record.clientReportId === value.clientReportId)) {
        throw { driverError: { code: 'ER_DUP_ENTRY' } };
      }
      const record = { ...clone(value), id: records.length + 1 };
      records.push(record);
      writes.push({ kind: 'save', value: clone(value) });
      return clone(record);
    },
    async update({ id }, value) {
      Object.assign(records.find(record => record.id === id), clone(value));
      writes.push({ kind: 'update', value: clone(value) });
    },
    async findAndCount(options) {
      repo.lastListing = options;
      return [records.map(clone), records.length];
    },
  };
  const editions = { async find() { return [{ key: '16_line' }, { key: 'kanzul_iman' }]; } };
  return { repo, records, writes, service: new PageReportsService(repo, editions, { now: () => currentTime }) };
}

function request(guard, { peer = '203.0.113.5', forwarded, ip = 'ignored-forwarded-ip', json = true, method = 'POST' } = {}) {
  const headers = {};
  let error;
  guard({ method, ip, headers: { 'x-forwarded-for': forwarded }, socket: { remoteAddress: peer }, is: () => json },
    { setHeader(key, value) { headers[key] = value; } }, value => { error = value; });
  return { error, headers };
}

test('normalizes known edition aliases and whitespace, returning only an exact receipt', async () => {
  const { service, records } = fixture();
  const receipt = await service.submit({ ...payload, editionKey: ' 16_LINE ', description: ' Page details ' });
  assert.deepEqual(receipt, { success: true, clientReportId: payload.clientReportId, reportId: 1 });
  assert.equal(records[0].editionKey, '16_lines');
  assert.equal(records[0].description, 'Page details');
  assert.equal(records[0].status, 'open');
  assert.equal(records[0].reviewNote, '');
  assert.equal(records[0].reviewedAt, null);
});

test('normalizes the supported Kanzul Iman alias', async () => {
  const { service, records } = fixture();
  await service.submit({ ...payload, editionKey: 'KanzulIman' });
  assert.equal(records[0].editionKey, 'kanzul_iman');
});

test('replays an identical normalized report without inserting or resetting admin review', async () => {
  const { service, records, writes } = fixture();
  const first = await service.submit(payload);
  await service.review(first.reportId, { status: 'resolved', reviewNote: 'Checked' });
  assert.deepEqual(await service.submit({ ...payload, editionKey: '16_line', description: ' Page details ' }), first);
  assert.equal(records.length, 1);
  assert.equal(writes.length, 2);
  assert.equal(records[0].status, 'resolved');
  assert.equal(records[0].reviewNote, 'Checked');
});

for (const [name, change] of [
  ['edition', { editionKey: 'kanzul_iman' }], ['page', { pageNumber: 43 }],
  ['issue', { issueType: 'missing' }], ['description', { description: 'Different details' }],
]) test(`an existing client ID cannot be reused with a different ${name}`, async () => {
  const { service, records, writes } = fixture();
  await service.submit(payload);
  await assert.rejects(service.submit({ ...payload, ...change }), hasStatus(409));
  assert.equal(records.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(records[0].description, payload.description);
});

for (const [name, change] of [
  ['extra identity field', { deviceId: 'forbidden' }], ['extra GPS field', { latitude: 24.8 }],
  ['unknown issue', { issueType: 'audio' }], ['fractional page', { pageNumber: 1.5 }],
  ['zero page', { pageNumber: 0 }], ['oversized page', { pageNumber: 10001 }],
  ['string page', { pageNumber: '42' }], ['uppercase client ID', { clientReportId: 'AB'.repeat(16) }],
  ['short client ID', { clientReportId: 'abc' }], ['long description', { description: 'x'.repeat(1001) }],
  ['NUL', { description: 'bad\u0000text' }], ['vertical tab', { description: 'bad\u000btext' }],
  ['DEL', { description: 'bad\u007ftext' }], ['missing description', { description: undefined }],
  ['unknown edition', { editionKey: 'unknown_edition' }],
]) test(`rejects ${name} without a write`, async () => {
  const { service, writes } = fixture();
  await assert.rejects(service.submit({ ...payload, ...change }), hasStatus(400));
  assert.equal(writes.length, 0);
});

test('accepts optional empty details and ordinary tab/newline/carriage-return text', async () => {
  const { service, records } = fixture();
  await service.submit({ ...payload, description: '' });
  await service.submit({ ...payload, clientReportId: 'cd'.repeat(16), description: 'a\tb\nc\rd' });
  assert.equal(records[0].description, '');
  assert.equal(records[1].description, 'a\tb\nc\rd');
});

for (const conflict of [false, true]) test(`a duplicate-insert race ${conflict ? 'rejects a changed payload' : 'returns the winner receipt'}`, async () => {
  const { service, repo, records } = fixture();
  repo.save = async value => {
    records.push({ ...clone(value), id: 7, ...(conflict ? { pageNumber: value.pageNumber + 1 } : {}) });
    throw { driverError: { code: 'ER_DUP_ENTRY' } };
  };
  if (conflict) await assert.rejects(service.submit(payload), hasStatus(409));
  else assert.deepEqual(await service.submit(payload), { success: true, clientReportId: payload.clientReportId, reportId: 7 });
  assert.equal(records.length, 1);
});

test('admin review updates only status, optional note and review timestamp', async () => {
  const { service, records, writes } = fixture();
  await service.submit(payload);
  await service.review('1', { status: 'in_review', reviewNote: ' Verify scan ' });
  assert.deepEqual(Object.keys(writes.at(-1).value).sort(), ['reviewNote', 'reviewedAt', 'status']);
  assert.equal(records[0].description, payload.description);
  assert.equal(records[0].editionKey, payload.editionKey);
  assert.equal(records[0].pageNumber, payload.pageNumber);
  assert.equal(records[0].reviewNote, 'Verify scan');
  assert.deepEqual(records[0].reviewedAt, currentTime);
  await service.review(1, { status: 'open' });
  assert.deepEqual(Object.keys(writes.at(-1).value).sort(), ['reviewedAt', 'status']);
  assert.equal(records[0].reviewNote, 'Verify scan');
  assert.equal(records[0].reviewedAt, null);
});

test('admin review rejects content changes, invalid statuses and invalid or missing IDs', async () => {
  const { service, writes } = fixture();
  await service.submit(payload);
  await assert.rejects(service.review(1, { status: 'resolved', description: 'Cannot change Quran' }), hasStatus(400));
  await assert.rejects(service.review(1, { status: 'automatic_quran_change' }), hasStatus(400));
  await assert.rejects(service.review(0, { status: 'open' }), hasStatus(400));
  await assert.rejects(service.review('999', { status: 'open' }), hasStatus(404));
  assert.equal(writes.length, 1);
});

test('listing validates filters and caps pagination', async () => {
  const { service, repo } = fixture();
  const result = await service.findAll('2', '9999', 'resolved');
  assert.equal(repo.lastListing.take, 100);
  assert.equal(repo.lastListing.skip, 100);
  assert.deepEqual(repo.lastListing.where, { status: 'resolved' });
  assert.equal(result.meta.pageSize, 100);
  await assert.rejects(service.findAll('1000001'), hasStatus(400));
  await assert.rejects(service.findAll(1, 0), hasStatus(400));
  await assert.rejects(service.findAll(1, 10, ['open']), hasStatus(400));
});

for (const operation of ['submit', 'findAll', 'review']) test(`missing report table returns a retryable 503 for ${operation}`, async () => {
  const { service, repo } = fixture();
  repo.findOne = repo.findAndCount = async () => { throw { driverError: { code: 'ER_NO_SUCH_TABLE' } }; };
  const result = operation === 'submit' ? service.submit(payload)
    : operation === 'review' ? service.review(1, { status: 'open' }) : service.findAll();
  await assert.rejects(result, error => error?.statusCode === 503 && /retried later/.test(error.message));
});

for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) test(`trusted proxy ${peer} ignores spoofed leftmost XFF when enforcing 6/client`, () => {
  const guard = createPageReportSubmissionGuard();
  for (let i = 0; i < 6; i++) assert.equal(request(guard, { peer, forwarded: `198.51.100.${i}, 203.0.113.5`, ip: `198.51.100.${i}` }).error, undefined);
  const blocked = request(guard, { peer, forwarded: '198.51.100.99, 203.0.113.5', ip: '198.51.100.99' });
  assert.equal(blocked.error?.statusCode, 429);
  assert.equal(blocked.headers['Cache-Control'], 'no-store');
  assert(Number(blocked.headers['Retry-After']) > 0);
  assert.equal(request(guard, { peer, forwarded: '198.51.100.99, 203.0.113.6' }).error, undefined);
});

test('a direct socket client cannot change quota identity with any forwarded header or req.ip', () => {
  const guard = createPageReportSubmissionGuard();
  for (let i = 0; i < 6; i++) assert.equal(request(guard, { peer: '203.0.113.7', forwarded: `198.51.100.${i}`, ip: `198.51.100.${i}` }).error, undefined);
  assert.equal(request(guard, { peer: '203.0.113.7', forwarded: '198.51.100.99' }).error?.statusCode, 429);
});

test('missing or malformed rightmost forwarded addresses fall back to the trusted socket peer', () => {
  const guard = createPageReportSubmissionGuard();
  for (const forwarded of [undefined, '', 'not-an-ip', '198.51.100.1,', '198.51.100.2:80', ['198.51.100.3']]) {
    assert.equal(request(guard, { peer: '127.0.0.1', forwarded }).error, undefined);
  }
  assert.equal(request(guard, { peer: '127.0.0.1', forwarded: '198.51.100.4, malformed' }).error?.statusCode, 429);
});

test('validated rightmost IPv6 addresses are accepted and stay in the same quota despite whitespace', () => {
  const guard = createPageReportSubmissionGuard();
  for (let i = 0; i < 6; i++) assert.equal(request(guard, { peer: '::1', forwarded: `198.51.100.${i},  2001:db8::5 ` }).error, undefined);
  assert.equal(request(guard, { peer: '::1', forwarded: '2001:db8::5' }).error?.statusCode, 429);
});

test('the global 120/minute quota still applies across valid proxied clients', () => {
  const guard = createPageReportSubmissionGuard();
  for (let i = 0; i < 120; i++) assert.equal(request(guard, { peer: '127.0.0.1', forwarded: `spoof, 198.51.100.${Math.floor(i / 6)}` }).error, undefined);
  assert.equal(request(guard, { peer: '127.0.0.1', forwarded: 'spoof, 198.51.100.100' }).error?.statusCode, 429);
});

test('the guard rejects non-JSON submissions and leaves non-POST requests outside submission quotas', () => {
  assert.equal(request(createPageReportSubmissionGuard(), { json: false }).error?.statusCode, 415);
  const guard = createPageReportSubmissionGuard();
  for (let i = 0; i < 10; i++) assert.equal(request(guard, { method: 'GET' }).error, undefined);
  for (let i = 0; i < 6; i++) assert.equal(request(guard).error, undefined);
  assert.equal(request(guard).error?.statusCode, 429);
});

test('report entity opts out of schema synchronization and declares exact client-ID uniqueness', () => {
  const metadata = getMetadataArgsStorage();
  assert.equal(metadata.tables.find(item => item.target === PageReport).synchronize, false);
  assert(metadata.indices.some(item => item.target === PageReport && item.unique && item.columns.join(',') === 'clientReportId'));
  assert(metadata.indices.some(item => item.target === PageReport && item.columns.join(',') === 'status,createdAt,id'));
  const clientId = metadata.columns.find(item => item.target === PageReport && item.propertyName === 'clientReportId');
  assert.equal(clientId.options.charset, 'ascii');
  assert.equal(clientId.options.collation, 'ascii_bin');
});

test('manual table setup disables broad schema actions and only creates its own table', () => {
  const script = readFileSync(new URL('../server/scripts/create-page-reports.ts', import.meta.url), 'utf8');
  assert(script.includes('synchronize: false, migrationsRun: false, dropSchema: false'));
  const queries = [...script.matchAll(/runner\.query\(`([\s\S]*?)`\)/g)].map(match => match[1]);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^CREATE TABLE IF NOT EXISTS page_reports/);
  assert(!/\b(?:ALTER|DROP|TRUNCATE|UPDATE|DELETE|INSERT)\b/i.test(queries[0]));
  assert(script.includes("runner.getTable('page_reports')"));
  assert(script.includes('No automatic repair was attempted.'));
});
