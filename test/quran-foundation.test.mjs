import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url), loaded = new Map();
function source(relative) {
  const filename = path.resolve(root, relative);
  if (loaded.has(filename)) return loaded.get(filename).exports;
  const module = { exports: {} }; loaded.set(filename, module);
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2021,
    module: ts.ModuleKind.CommonJS, esModuleInterop: true }, fileName: filename }).outputText;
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
const { QuranFoundationClient, QuranFoundationError, QF_DEFAULT_SCOPES, qfConfigFromEnvironment, canonicalQfResources,
  validateQfRelativePath, parseQfCorpusWords, verifyQfWordAlignment } = source('server/study/quran_foundation.service.ts');
const { runQuranFoundationDoctor } = source('server/scripts/check-quran-foundation.ts');
const credentials = { QF_CLIENT_ID: 'mock-client', QF_CLIENT_SECRET: 'mock-private-secret' };
const code = expected => error => error instanceof QuranFoundationError && error.code === expected && error.message === expected;
const chapters = () => Array.from({ length: 114 }, (_, index) => ({ id: index + 1, verses_count: index < 80 ? 55 : 54 }));
const response = (body, status = 200, extra = {}) => ({ status, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...extra } });
const token = value => response({ access_token: value, expires_in: 3600, token_type: 'Bearer' });
const sync = (mutations = [], extra = {}) => response({ sync: { sync_until_sequence: 12, has_more: false, next_page_url: null,
  next_sync_token: 'DO_NOT_PRINT_OPAQUE_CURSOR', mutations, ...extra } }, 200, { 'cache-control': 'no-store' });
const mutation = (group, id) => ({ sequence: 12, type: 'RESOURCE_CREATE', resource_group: group, resource_id: id,
  snapshot_url: `/api/v4/resources/snapshots/${group}/${id}` });
const snapshot = (group = 'quran_core', id = 1, records = []) => ({ resource_group: group, resource_id: id,
  resource_content_id: group === 'quran_core' ? null : id, schema_version: 1, sync_sequence: 12, records });
function fixture(route, env = credentials, options = {}) {
  const calls = [];
  const client = new QuranFoundationClient(qfConfigFromEnvironment(env), { ...options, transport: async request => {
    calls.push(request);
    return route(request, calls);
  } });
  return { client, calls };
}
function standardRoute(request) {
  if (request.method === 'POST') return token('MOCK_ACCESS_TOKEN');
  if (request.url.includes('/chapters')) return response({ chapters: chapters() });
  if (request.url.includes('/resources/translations')) return response({ translations: [{ id: 97, name: 'Mock translation', language_name: 'urdu' }] });
  if (request.url.includes('/resources/sync')) return sync([mutation('quran_core', 1), mutation('mushafs', 4), mutation('word_by_word_translations', 217)]);
  throw new Error('Unexpected mock route');
}

test('configuration defaults to prelive and least read scopes; legacy content is only explicit', () => {
  const config = qfConfigFromEnvironment(credentials);
  assert.equal(config.environment, 'prelive'); assert.deepEqual([...config.scopes].sort(), [...QF_DEFAULT_SCOPES].sort());
  assert(!config.scopes.includes('content'));
  assert.deepEqual(qfConfigFromEnvironment({ ...credentials, QF_SCOPES: 'content' }).scopes, ['content']);
  assert.deepEqual(qfConfigFromEnvironment({ ...credentials, QF_SCOPES: 'content.read' }).scopes, ['content.read']);
  for (const extra of [{ QF_ENV: 'prod' }, { QF_SCOPES: '' }, { QF_SCOPES: 'content content.sync.read' }, { QF_SCOPES: 'content.read content.sync.read' }, { QF_SCOPES: 'openid user.write' }]) {
    assert.throws(() => qfConfigFromEnvironment({ ...credentials, ...extra }), code('QF_CONFIG_INVALID'));
  }
  assert.throws(() => qfConfigFromEnvironment({}), code('QF_NOT_CONFIGURED'));
});

test('OAuth and API use fixed matching hosts, Basic auth, granular scopes and secret-free client serialization', async () => {
  const f = fixture(standardRoute);
  await f.client.chapters(); await f.client.translationCatalog('ur');
  const auth = f.calls[0];
  assert.equal(auth.url, 'https://prelive-oauth2.quran.foundation/oauth2/token'); assert.equal(auth.method, 'POST');
  assert.equal(Buffer.from(auth.headers.Authorization.slice(6), 'base64').toString(), 'mock-client:mock-private-secret');
  const form = new URLSearchParams(auth.body);
  assert.equal(form.get('grant_type'), 'client_credentials'); assert.deepEqual(form.get('scope').split(' ').sort(), [...QF_DEFAULT_SCOPES].sort());
  assert(f.calls.slice(1).every(call => call.method === 'GET' && call.url.startsWith('https://apis-prelive.quran.foundation/content/api/v4/') && call.headers['x-auth-token'] === 'MOCK_ACCESS_TOKEN' && call.headers['x-client-id'] === 'mock-client'));
  assert(!JSON.stringify(f.client).includes('mock-private-secret')); assert(!JSON.stringify(f.client).includes('MOCK_ACCESS_TOKEN'));
  const production = fixture(standardRoute, { ...credentials, QF_ENV: 'production' }); await production.client.chapters();
  assert.equal(production.calls[0].url, 'https://oauth2.quran.foundation/oauth2/token');
  assert(production.calls[1].url.startsWith('https://apis.quran.foundation/content/'));
  const legacyRead = fixture(standardRoute, { ...credentials, QF_SCOPES: 'content.read' }); await legacyRead.client.chapters();
  assert.equal(new URLSearchParams(legacyRead.calls[0].body).get('scope'), 'content.read');
});

test('prelive health accepts only its documented limited catalog or full metadata; production rejects partial data', async () => {
  const limited = [{ id: 1, verses_count: 7 }, { id: 2, verses_count: 286 }];
  const route = request => request.url.includes('/chapters') ? response({ chapters: limited }) : standardRoute(request);
  const prelive = fixture(route);
  assert.equal((await prelive.client.chapters()).length, 2);
  const health = await runQuranFoundationDoctor([], credentials, { clientFactory: () => prelive.client });
  assert.equal(health.ok, true); assert.equal(health.counts.canonicalVerses, 293);
  assert.deepEqual(health.metadataCoverage, { status: 'prelive_partial', fullCatalog: false, preliveDatasetLimited: true, completeQuranDataVerified: false });
  assert.equal(health.scanMappingVerified, false);
  const production = fixture(route, { ...credentials, QF_ENV: 'production' });
  await assert.rejects(production.client.chapters(), code('QF_MALFORMED_RESPONSE'));
  for (const partial of [[limited[0]], [{ ...limited[0] }, { id: 3, verses_count: 286 }], [{ ...limited[0] }, { id: 2, verses_count: 285 }]]) {
    const invalid = fixture(request => request.method === 'POST' ? token('TOKEN') : response({ chapters: partial }));
    await assert.rejects(invalid.client.chapters(), code('QF_MALFORMED_RESPONSE'));
  }
  const fullPrelive = fixture(standardRoute);
  const fullHealth = await runQuranFoundationDoctor([], credentials, { clientFactory: () => fullPrelive.client });
  assert.equal(fullHealth.metadataCoverage.status, 'full_catalog'); assert.equal(fullHealth.metadataCoverage.preliveDatasetLimited, true);
});

test('token fetch is singleflight and reused until the expiry safety window', async () => {
  let now = 0, authCalls = 0;
  const f = fixture(request => request.method === 'POST' ? (++authCalls, response({ access_token: `TOKEN_${authCalls}`, token_type: 'Bearer', expires_in: 60 })) : response({ chapters: chapters() }), credentials, { now: () => now });
  await Promise.all(Array.from({ length: 12 }, () => f.client.chapters())); assert.equal(authCalls, 1);
  now = 29000; await f.client.chapters(); assert.equal(authCalls, 1);
  now = 31000; await Promise.all([f.client.chapters(), f.client.chapters()]); assert.equal(authCalls, 2);
});

test('parallel stale-token 401s share one refresh and each API request retries only once', async () => {
  let issued = 0;
  const f = fixture(request => {
    if (request.method === 'POST') return token(`TOKEN_${++issued}`);
    return request.headers['x-auth-token'] === 'TOKEN_1' ? response({ message: 'DO_NOT_PRINT_SECRET' }, 401) : response({ chapters: chapters() });
  });
  await Promise.all(Array.from({ length: 8 }, () => f.client.chapters())); assert.equal(issued, 2);
  const denied = fixture(request => request.method === 'POST' ? token('BAD_TOKEN') : response({ message: 'DO_NOT_PRINT_SECRET' }, 401));
  await assert.rejects(denied.client.chapters(), code('QF_AUTH_REJECTED'));
  assert.equal(denied.calls.filter(call => call.method === 'POST').length, 2); assert.equal(denied.calls.filter(call => call.method === 'GET').length, 2);
  assert(denied.calls.every(call => !call.url.includes('://apis.quran.foundation')));
});

test('invalid scope and forbidden calls never escalate scopes, switch environment or leak error bodies', async () => {
  const badScope = fixture(() => response({ error: 'invalid_scope', error_description: 'mock-private-secret' }, 400));
  await assert.rejects(badScope.client.chapters(), code('QF_SCOPE_REJECTED')); assert.equal(badScope.calls.length, 1);
  const forbidden = fixture(request => request.method === 'POST' ? token('MOCK_ACCESS_TOKEN') : response({ message: 'mock-private-secret MOCK_ACCESS_TOKEN' }, 403));
  await assert.rejects(forbidden.client.chapters(), code('QF_PERMISSION_DENIED')); assert.equal(forbidden.calls.length, 2);
  const network = fixture(() => { throw new Error('mock-private-secret raw network URL'); });
  await assert.rejects(network.client.chapters(), code('QF_TRANSPORT_FAILED'));
});

test('redirects, HTML, encodings, oversized data and transport timeouts fail with bounded safe codes', async () => {
  for (const [result, expected] of [
    [response({}, 302, { location: 'https://foreign.invalid/steal' }), 'QF_REDIRECT_BLOCKED'],
    [{ status: 200, headers: { 'content-type': 'text/html' }, body: '<html>secret</html>' }, 'QF_MALFORMED_RESPONSE'],
    [response({}, 200, { 'content-encoding': 'gzip' }), 'QF_MALFORMED_RESPONSE'],
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: 'x'.repeat(65537) }, 'QF_RESPONSE_TOO_LARGE'],
  ]) {
    const f = fixture(() => result); await assert.rejects(f.client.chapters(), code(expected)); assert.equal(f.calls.length, 1);
  }
  const timeout = fixture(() => { throw new QuranFoundationError('QF_TIMEOUT'); });
  await assert.rejects(timeout.client.chapters(), code('QF_TIMEOUT'));
});

test('sync canonicalizes resource filters, discovers word resources and validates every returned path', async () => {
  assert.equal(canonicalQfResources('translations:97,19,97;mushafs:4;quran_core:1'), 'mushafs:4;quran_core:1;translations:19,97');
  const f = fixture(request => request.method === 'POST' ? token('TOKEN') : new URL(request.url).searchParams.has('cursor') ? sync([]) : sync([mutation('word_by_word_translations', 217)], { has_more: true, next_page_url: '/api/v4/resources/sync?cursor=OPAQUE', next_sync_token: null }));
  const first = await f.client.syncBootstrap(); assert.equal(first.mutations[0].resource_id, 217);
  const filter = new URL(f.calls[1].url).searchParams.get('resources');
  assert(filter.includes('word_by_word_translations:*')); assert(!filter.includes(':85'));
  const last = await f.client.nextSyncPage(first.next_page_url); assert.equal(last.has_more, false);
  for (const value of ['https://foreign.invalid/api/v4/resources/sync?cursor=x', '//foreign.invalid/x', '/api/v4/resources/sync?cursor=x&redirect=https://foreign.invalid', '/api/v4/resources/sync?cursor=%0aBAD', '/api/v4/resources/sync?cursor=a&cursor=b', '/api/v4/../resources/sync?cursor=a']) {
    assert.throws(() => validateQfRelativePath(value, 'sync'), code('QF_PATH_REJECTED'));
  }
  const evil = fixture(request => request.method === 'POST' ? token('TOKEN') : sync([{ ...mutation('mushafs', 4), snapshot_url: 'https://foreign.invalid/secret' }]));
  await assert.rejects(evil.client.syncBootstrap(), code('QF_PATH_REJECTED')); assert.equal(evil.calls.length, 2);
});

test('snapshots require no-store, supported schema1, matching resource identity and object records', async () => {
  for (const [body, headers, expected] of [
    [snapshot(), {}, 'QF_CACHE_POLICY_INVALID'],
    [{ ...snapshot(), schema_version: 2 }, { 'cache-control': 'no-store' }, 'QF_SNAPSHOT_SCHEMA'],
    [snapshot('mushafs', 4), { 'cache-control': 'no-store' }, 'QF_SNAPSHOT_SCHEMA'],
    [{ ...snapshot(), records: [1] }, { 'cache-control': 'no-store' }, 'QF_SNAPSHOT_SCHEMA'],
  ]) {
    const f = fixture(request => request.method === 'POST' ? token('TOKEN') : response(body, 200, headers));
    await assert.rejects(f.client.snapshot('quran_core', 1), code(expected));
  }
  const valid = fixture(request => request.method === 'POST' ? token('TOKEN') : response(snapshot('word_by_word_translations', 217, [{ word_id: 1, text: 'Mock' }]), 200, { 'cache-control': 'private, no-store' }));
  assert.equal((await valid.client.snapshot('word_by_word_translations', 217)).records.length, 1);
  await valid.client.snapshot('word_by_word_translations', 217); assert.equal(valid.calls.filter(call => call.method === 'GET').length, 2);
  await assert.rejects(valid.client.snapshotFromPath('/api/v4/resources/snapshots/translations/1?redirect=x'), code('QF_PATH_REJECTED'));
});

function doctorFixture(extra = {}) {
  const provider = fixture(standardRoute);
  const env = { ...credentials, UNRELATED_SECRET: 'must-stay-local' };
  return { provider, env, deps: { clientFactory: () => provider.client, ...extra } };
}
test('doctor defaults to metadata only and prints no keys, tokens, resource names or opaque cursors', async () => {
  const f = doctorFixture(); const before = { ...f.env };
  const result = await runQuranFoundationDoctor([], f.env, f.deps);
  assert.equal(result.ok, true); assert.equal(result.mode, 'metadata'); assert.equal(result.environment, 'prelive');
  assert.equal(result.counts.canonicalVerses, 6236); assert(result.resources.some(resource => resource.group === 'word_by_word_translations' && resource.id === 217));
  assert(f.provider.calls.every(call => !call.url.includes('/snapshots/')));
  const printed = JSON.stringify(result);
  for (const secret of ['mock-client', 'mock-private-secret', 'MOCK_ACCESS_TOKEN', 'DO_NOT_PRINT_OPAQUE_CURSOR', 'must-stay-local', 'Mock translation']) assert(!printed.includes(secret));
  assert.deepEqual(f.env, before); assert.equal(result.scanMappingVerified, false);
});

test('credentials-file parsing is explicit and nonmutating; invalid arguments/files never call provider', async () => {
  const original = { QF_ENV: 'production', UNRELATED: 'private' }; let selected;
  const f = doctorFixture();
  const result = await runQuranFoundationDoctor(['--credentials-file', 'operator-private.env'], original, { clientFactory: config => { selected = config; return f.provider.client; },
    readText: async (filename, maximum) => { assert.equal(filename, 'operator-private.env'); assert.equal(maximum, 16384); return 'QF_CLIENT_ID=mock-client\nQF_CLIENT_SECRET=mock-private-secret\nQF_ENV=prelive\nUNRELATED=dontcopy'; } });
  assert.equal(result.ok, true); assert.equal(selected.environment, 'prelive'); assert.deepEqual(original, { QF_ENV: 'production', UNRELATED: 'private' }); assert(!('UNRELATED' in selected));
  let calls = 0; const deps = { clientFactory() { calls++; throw new Error('must not call'); }, readText: async () => { throw new Error('secret path'); } };
  assert.equal((await runQuranFoundationDoctor(['--alignment'], credentials, deps)).error, 'QF_ARGUMENTS_INVALID');
  assert.equal((await runQuranFoundationDoctor(['--credentials-file', 'private'], credentials, deps)).error, 'QF_CREDENTIAL_FILE_INVALID');
  assert.equal((await runQuranFoundationDoctor([], {}, deps)).error, 'QF_NOT_CONFIGURED'); assert.equal(calls, 0);
});

const corpus = '# Quranic Arabic Corpus (morphology, version 0.4)\nLOCATION\tFORM\tTAG\tFEATURES\n(1:1:1:1)\tbi\tP\tPREFIX\n(1:1:1:2)\tsomi\tN\tSTEM\n';
const coreWord = { record_type: 'word', id: 1, verse_id: 1, chapter_id: 1, position: 1, verse_key: '1:1', location: '1:1:1', char_type_id: 1, char_type_name: 'word', text_indopak: 'بِسْمِ' };
const core = () => snapshot('quran_core', 1, [{ record_type: 'chapter', id: 1 }, { record_type: 'verse', id: 1, chapter_id: 1, verse_number: 1, verse_key: '1:1' }, { ...coreWord }]);
const mushaf = () => snapshot('mushafs', 4, [{ record_type: 'mushaf', id: 4 }, { record_type: 'mushaf_word', id: 1, mushaf_id: 4, word_id: 1, verse_id: 1, source_verse_id: 1, position_in_verse: 1, page_number: 1, line_number: 1, char_type_name: 'word', text: 'بِسْمِ' }]);
test('Corpus parser preserves source Arabic, rejects broken segment/word order and partial alignment never succeeds', () => {
  assert.equal(parseQfCorpusWords(corpus).get('1:1:1'), 'بِسْمِ');
  assert.throws(() => parseQfCorpusWords(corpus.replace('(1:1:1:2)', '(1:1:1:3)')), code('QF_CORPUS_INVALID'));
  assert.throws(() => parseQfCorpusWords(corpus.replaceAll('(1:1:1:', '(1:1:2:')), code('QF_CORPUS_INVALID'));
  const result = verifyQfWordAlignment(corpus, core(), mushaf());
  assert.equal(result.matchedSourceWords, 1); assert.equal(result.matchedMushafWords, 1); assert.equal(result.mismatchCount, 0);
  assert.equal(result.ok, false); assert.equal(result.complete, false); assert.equal(result.scanMappingVerified, false);
});

test('Uthmani comparison uses joined Mushaf4.text only, preserves NFC and rejects text or canonical-join mismatches', () => {
  const alternate = core(); alternate.records[2].text_indopak = 'OTHER_SCRIPT'; alternate.records[2].text_uthmani_tajweed = '<tajweed>بِسْمِ</tajweed>';
  const valid = verifyQfWordAlignment(corpus, alternate, mushaf());
  assert.equal(valid.mismatchCount, 0); assert.equal(valid.matchedSourceWords, 1); assert.equal(valid.sourceTextField, 'mushafs:4.mushaf_word.text');
  const badText = mushaf(); badText.records[1].text = 'بسم';
  const mismatch = verifyQfWordAlignment(corpus, core(), badText);
  assert.equal(mismatch.matchedSourceWords, 0); assert(mismatch.mismatches.some(item => item.reason === 'source_text_mismatch'));
  for (const change of [{ word_id: 99 }, { position_in_verse: 2 }, { source_verse_id: 2 }]) {
    const badJoin = mushaf(); Object.assign(badJoin.records[1], change);
    assert.equal(verifyQfWordAlignment(corpus, core(), badJoin).matchedMushafWords, 0);
  }
  const composedCorpus = '# Quranic Arabic Corpus\n(1:1:1:1)\t>\tN\tSTEM\n';
  const equivalent = mushaf(); equivalent.records[1].text = 'ا\u0654';
  assert.equal(verifyQfWordAlignment(composedCorpus, core(), equivalent).matchedSourceWords, 1);
});

test('alignment mismatch output is bounded to canonical references, never rewritten Quran or raw provider text', () => {
  const count = 35, lines = ['# Quranic Arabic Corpus'];
  const provider = core(); provider.records = provider.records.slice(0, 2);
  const layout = mushaf(); layout.records = layout.records.slice(0, 1);
  for (let index = 1; index <= count; index++) {
    lines.push(`(1:1:${index}:1)\tb\tN\tSTEM`);
    provider.records.push({ ...coreWord, id: index, position: index, location: `1:1:${index}`, text_indopak: 'ب' });
    layout.records.push({ ...mushaf().records[1], id: index, word_id: index, position_in_verse: index, text: 'WRONG_SECRET_ARABIC_SOURCE' });
  }
  const result = verifyQfWordAlignment(lines.join('\n'), provider, layout);
  assert.equal(result.ok, false); assert.equal(result.mismatches.length, 20); assert(result.mismatchCount >= 35);
  assert(!JSON.stringify(result).includes('WRONG_SECRET_ARABIC_SOURCE')); assert.equal(result.glyphTextVerified, false);
});

test('doctor requires actual alignment inputs and discovered core1/mushaf4 rather than a successful placeholder', async () => {
  const missing = fixture(request => request.method === 'POST' ? token('TOKEN') : request.url.includes('/chapters') ? response({ chapters: chapters() }) : request.url.includes('/resources/translations') ? response({ translations: [] }) : sync([mutation('word_by_word_translations', 217)]));
  const absent = await runQuranFoundationDoctor(['--alignment', '--corpus-path', 'actual-corpus.txt'], credentials,
    { clientFactory: () => missing.client, readText: async () => corpus });
  assert.equal(absent.ok, false); assert.equal(absent.error, 'QF_ALIGNMENT_RESOURCE_MISSING');
  const full = fixture(request => request.method === 'POST' ? token('TOKEN') : request.url.includes('/snapshots/quran_core/1') ? response(core(), 200, { 'cache-control': 'no-store' }) : request.url.includes('/snapshots/mushafs/4') ? response(mushaf(), 200, { 'cache-control': 'no-store' }) : standardRoute(request));
  const partial = await runQuranFoundationDoctor(['--alignment', '--corpus-path', 'actual-corpus.txt'], credentials,
    { clientFactory: () => full.client, readText: async () => corpus });
  assert.equal(partial.ok, false); assert.equal(partial.error, 'QF_ALIGNMENT_MISMATCH'); assert.equal(partial.coverage.matchedSourceWords, 1);
  const filter = new URL(full.calls.find(call => call.url.includes('/resources/sync?')).url).searchParams.get('resources');
  assert(filter.includes('quran_core:1')); assert(filter.includes('mushafs:4')); assert(!filter.includes('mushafs:*'));
});

test('complete structural word alignment succeeds only at exact full counts and never certifies scan mapping', () => {
  const lines = ['# Quranic Arabic Corpus (mock complete cardinality fixture)'];
  const canonical = snapshot('quran_core', 1), layout = snapshot('mushafs', 4, [{ record_type: 'mushaf', id: 4 }]);
  let verseId = 0, wordId = 0, realWords = 0;
  for (let chapter = 1; chapter <= 114; chapter++) {
    canonical.records.push({ record_type: 'chapter', id: chapter });
    for (let verse = 1; verse <= (chapter <= 80 ? 55 : 54); verse++) {
      verseId++; const reference = `${chapter}:${verse}`;
      canonical.records.push({ record_type: 'verse', id: verseId, chapter_id: chapter, verse_number: verse, verse_key: reference });
      for (let position = 1; position <= (verseId <= 2597 ? 13 : 12); position++) {
        wordId++; realWords++; lines.push(`(${reference}:${position}:1)\tb\tN\tSTEM`);
        canonical.records.push({ ...coreWord, id: wordId, verse_id: verseId, chapter_id: chapter, position, verse_key: reference, location: `${reference}:${position}`, text_indopak: 'OTHER_SCRIPT', text_imlaei: 'OTHER_IMLAEI', text_uthmani_tajweed: '<tajweed>ب</tajweed>' });
        layout.records.push({ ...mushaf().records[1], id: realWords, word_id: wordId, verse_id: verseId, source_verse_id: verseId, position_in_verse: position, text: 'ب' });
      }
      canonical.records.push({ record_type: 'word', id: ++wordId, char_type_name: 'end' });
    }
  }
  assert.equal(realWords, 77429); assert.equal(wordId, 83665);
  const result = verifyQfWordAlignment(lines.join('\n'), canonical, layout);
  assert.equal(result.ok, true); assert.equal(result.matchedMushafWords, 77429); assert.equal(result.scanMappingVerified, false);
  const changed = layout.records.find(row => row.record_type === 'mushaf_word');
  changed.text = 'ت';
  const wrongUthmani = verifyQfWordAlignment(lines.join('\n'), canonical, layout);
  assert.equal(wrongUthmani.matchedSourceWords, 77428); assert.equal(wrongUthmani.ok, false);
  changed.text = 'ب';
  layout.records.pop(); const incomplete = verifyQfWordAlignment(lines.join('\n'), canonical, layout);
  assert.equal(incomplete.ok, false); assert(incomplete.mismatchCount > 0);
});
