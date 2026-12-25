import * as https from 'https';

export const QF_DEFAULT_SCOPES = ['content.quran.read', 'content.translations.read', 'content.metadata.read', 'content.sync.read'] as const;
export const QF_RESOURCE_GROUPS = ['quran_core', 'mushafs', 'translations', 'word_by_word_translations', 'word_by_word_transliterations'] as const;
export type QfResourceGroup = typeof QF_RESOURCE_GROUPS[number] | 'chapter_recitations';
export type QfEnvironment = 'prelive' | 'production';
export type QfErrorCode = 'QF_NOT_CONFIGURED' | 'QF_CONFIG_INVALID' | 'QF_SCOPE_REJECTED' | 'QF_AUTH_REJECTED' |
  'QF_PERMISSION_DENIED' | 'QF_RATE_LIMITED' | 'QF_UPSTREAM_UNAVAILABLE' | 'QF_TRANSPORT_FAILED' | 'QF_TIMEOUT' |
  'QF_RESPONSE_TOO_LARGE' | 'QF_REDIRECT_BLOCKED' | 'QF_MALFORMED_RESPONSE' | 'QF_PATH_REJECTED' |
  'QF_CACHE_POLICY_INVALID' | 'QF_SNAPSHOT_SCHEMA' | 'QF_SYNC_SCHEMA' | 'QF_ARGUMENTS_INVALID' |
  'QF_CREDENTIAL_FILE_INVALID' | 'QF_CORPUS_INVALID' | 'QF_ALIGNMENT_RESOURCE_MISSING' | 'QF_ALIGNMENT_MISMATCH' | 'QF_SYNC_LIMIT';
export class QuranFoundationError extends Error {
  constructor(readonly code: QfErrorCode) { super(code); this.name = 'QuranFoundationError'; }
}
export type QfConfig = { environment: QfEnvironment; clientId: string; clientSecret: string; scopes: readonly string[] };
const HOSTS = {
  prelive: { auth: 'https://prelive-oauth2.quran.foundation', content: 'https://apis-prelive.quran.foundation/content' },
  production: { auth: 'https://oauth2.quran.foundation', content: 'https://apis.quran.foundation/content' },
} as const;
const KNOWN_SCOPES = new Set(['content', 'content.read', ...QF_DEFAULT_SCOPES, 'content.tafsirs.read', 'content.audio.read', 'content.hadith.read', 'content.answers.read', 'content.reflections.read']);
export function qfConfigFromEnvironment(env: Readonly<Record<string, string | undefined>> = process.env): QfConfig {
  const environment = env.QF_ENV ?? 'prelive';
  if (environment !== 'prelive' && environment !== 'production') throw new QuranFoundationError('QF_CONFIG_INVALID');
  const clientId = env.QF_CLIENT_ID?.trim();
  const clientSecret = env.QF_CLIENT_SECRET;
  if (!clientId || !clientSecret) throw new QuranFoundationError('QF_NOT_CONFIGURED');
  if (clientId.length > 2048 || /[:\s\u0000-\u001f\u007f]/.test(clientId) || clientSecret.length > 4096 || /[\u0000-\u001f\u007f]/.test(clientSecret)) throw new QuranFoundationError('QF_CONFIG_INVALID');
  const scopes = env.QF_SCOPES === undefined ? [...QF_DEFAULT_SCOPES] : [...new Set(env.QF_SCOPES.trim().split(/\s+/))];
  if (!scopes.length || scopes.length > 10 || scopes.some((scope) => !KNOWN_SCOPES.has(scope)) || scopes.some(scope => scope === 'content' || scope === 'content.read') && scopes.length !== 1) throw new QuranFoundationError('QF_CONFIG_INVALID');
  return { environment, clientId, clientSecret, scopes: scopes.sort() };
}
type QfHeaders = Record<string, string | string[] | undefined>;
export type QfRequest = { url: string; method: 'GET' | 'POST'; headers: Record<string, string>; body?: string; maxBytes: number; timeoutMs: number };
export type QfResponse = { status: number; headers: QfHeaders; body: Buffer | string };
export type QfTransport = (request: QfRequest) => Promise<QfResponse>;
function header(headers: QfHeaders, name: string) {
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(value) ? value.join(',') : value ?? '';
}
const requestHttps: QfTransport = input => new Promise((resolve, reject) => {
  let settled = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const finish = (error?: QuranFoundationError, result?: QfResponse) => {
    if (settled) return;
    settled = true;
    if (deadline) clearTimeout(deadline);
    if (error) reject(error); else resolve(result!);
  };
  const request = https.request(input.url, { method: input.method, headers: input.headers }, response => {
    response.on('error', () => finish(new QuranFoundationError('QF_TRANSPORT_FAILED')));
    response.on('aborted', () => finish(new QuranFoundationError('QF_TRANSPORT_FAILED')));
    const length = Number(response.headers['content-length']);
    if (Number.isFinite(length) && length > input.maxBytes) {
      finish(new QuranFoundationError('QF_RESPONSE_TOO_LARGE')); response.destroy(); request.destroy(); return;
    }
    const chunks: Buffer[] = []; let bytes = 0;
    response.on('data', (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > input.maxBytes) { finish(new QuranFoundationError('QF_RESPONSE_TOO_LARGE')); response.destroy(); request.destroy(); }
      else chunks.push(buffer);
    });
    response.on('end', () => finish(undefined, { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }));
  });
  deadline = setTimeout(() => { finish(new QuranFoundationError('QF_TIMEOUT')); request.destroy(); }, input.timeoutMs);
  request.setTimeout(input.timeoutMs, () => { finish(new QuranFoundationError('QF_TIMEOUT')); request.destroy(); });
  request.on('error', () => finish(new QuranFoundationError('QF_TRANSPORT_FAILED')));
  if (input.body !== undefined) request.write(input.body);
  request.end();
});
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const integer = (value: unknown, minimum = 1): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
const group = (value: unknown): value is QfResourceGroup => value === 'chapter_recitations' || typeof value === 'string' && (QF_RESOURCE_GROUPS as readonly string[]).includes(value);
function json(response: QfResponse): Record<string, unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(header(response.headers, 'content-type'))) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
  try { const value: unknown = JSON.parse(response.body.toString()); if (isObject(value)) return value; } catch {}
  throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
}
function noStore(response: QfResponse) {
  if (!header(response.headers, 'cache-control').toLowerCase().split(',').map(value => value.trim()).includes('no-store')) throw new QuranFoundationError('QF_CACHE_POLICY_INVALID');
}
export function canonicalQfResources(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 4096) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
  const filters = new Map<string, string>();
  for (const item of value.split(';')) {
    const match = /^([a-z_]+):(\*|[1-9]\d*(?:,[1-9]\d*)*)$/.exec(item);
    if (!match || !group(match[1]) || filters.has(match[1])) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    const ids = match[2] === '*' ? ['*'] : [...new Set(match[2].split(',').map(Number))].sort((a, b) => a - b);
    if (ids.length > 1000 || ids.some(id => id !== '*' && !integer(id))) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    filters.set(match[1], ids.join(','));
  }
  return [...filters].sort(([left], [right]) => left.localeCompare(right)).map(([name, ids]) => `${name}:${ids}`).join(';');
}
export function validateQfRelativePath(value: unknown, kind: 'sync' | 'snapshot'): string {
  if (typeof value !== 'string' || value.length > 12000 || /[\u0000-\u0020\u007f#\\]/.test(value)) throw new QuranFoundationError('QF_PATH_REJECTED');
  if (kind === 'snapshot') {
    const match = /^\/api\/v4\/resources\/snapshots\/([a-z_]+)\/([1-9]\d*)$/.exec(value);
    if (!match || !group(match[1]) || !integer(Number(match[2])) || match[1] === 'quran_core' && Number(match[2]) !== 1) throw new QuranFoundationError('QF_PATH_REJECTED');
  } else {
    if (!value.startsWith('/api/v4/resources/sync?')) throw new QuranFoundationError('QF_PATH_REJECTED');
    const url = new URL(value, 'https://local.invalid');
    const keys = [...url.searchParams.keys()];
    const cursor = url.searchParams.get('cursor');
    if (url.pathname !== '/api/v4/resources/sync' || new Set(keys).size !== keys.length || keys.some(key => !['cursor', 'per_page'].includes(key)) ||
        !cursor || cursor.length > 8192 || /[\u0000-\u001f\u007f]/.test(cursor) ||
        url.searchParams.has('per_page') && (!/^\d{1,3}$/.test(url.searchParams.get('per_page')!) || Number(url.searchParams.get('per_page')) < 1 || Number(url.searchParams.get('per_page')) > 100)) throw new QuranFoundationError('QF_PATH_REJECTED');
  }
  return value;
}
export type QfMutation = { sequence: number; type: string; resource_group: QfResourceGroup; resource_id: number; snapshot_url: string | null };
export type QfSyncPage = { sync_until_sequence: number; has_more: boolean; next_page_url: string | null; next_sync_token: string | null; mutations: QfMutation[] };
export type QfSnapshot = { resource_group: QfResourceGroup; resource_id: number; resource_content_id: number | null; schema_version: 1; sync_sequence: number; records: Record<string, unknown>[] };
export class QuranFoundationClient {
  readonly environment: QfEnvironment;
  #config: QfConfig;
  #cached?: { token: string; expiresAt: number };
  #inflight?: Promise<string>;
  private readonly transport: QfTransport;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  constructor(config: QfConfig, options: { transport?: QfTransport; now?: () => number; timeoutMs?: number } = {}) {
    if (!config || !Array.isArray(config.scopes) || config.scopes.some(scope => typeof scope !== 'string')) throw new QuranFoundationError('QF_CONFIG_INVALID');
    this.#config = qfConfigFromEnvironment({ QF_CLIENT_ID: config.clientId, QF_CLIENT_SECRET: config.clientSecret, QF_ENV: config.environment, QF_SCOPES: config.scopes.join(' ') });
    this.environment = this.#config.environment;
    this.transport = options.transport ?? requestHttps;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 15000;
    if (!integer(this.timeoutMs) || this.timeoutMs > 30000) throw new QuranFoundationError('QF_CONFIG_INVALID');
  }
  private async send(input: Omit<QfRequest, 'timeoutMs'>): Promise<QfResponse> {
    try {
      const result = await this.transport({ ...input, timeoutMs: this.timeoutMs });
      if (!integer(result.status, 100) || result.status > 599 || !result.headers || typeof result.headers !== 'object' ||
          !(typeof result.body === 'string' || Buffer.isBuffer(result.body))) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
      if (Buffer.byteLength(result.body) > input.maxBytes) throw new QuranFoundationError('QF_RESPONSE_TOO_LARGE');
      if (result.status >= 300 && result.status < 400) throw new QuranFoundationError('QF_REDIRECT_BLOCKED');
      const encoding = header(result.headers, 'content-encoding').trim().toLowerCase();
      if (encoding && encoding !== 'identity') throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
      return result;
    } catch (error) {
      if (error instanceof QuranFoundationError) throw error;
      throw new QuranFoundationError('QF_TRANSPORT_FAILED');
    }
  }
  private token(): Promise<string> {
    if (this.#cached && this.#cached.expiresAt - 30000 > this.now()) return Promise.resolve(this.#cached.token);
    if (this.#inflight) return this.#inflight;
    const started = this.now();
    const pending = (async () => {
      const body = new URLSearchParams({ grant_type: 'client_credentials', scope: this.#config.scopes.join(' ') }).toString();
      const result = await this.send({ url: `${HOSTS[this.environment].auth}/oauth2/token`, method: 'POST', body, maxBytes: 65536,
        headers: { Authorization: `Basic ${Buffer.from(`${this.#config.clientId}:${this.#config.clientSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'Accept-Encoding': 'identity' } });
      if (result.status !== 200) {
        let scopeError = false;
        try { scopeError = JSON.parse(result.body.toString()).error === 'invalid_scope'; } catch {}
        throw new QuranFoundationError(scopeError ? 'QF_SCOPE_REJECTED' : 'QF_AUTH_REJECTED');
      }
      const data = json(result);
      if (typeof data.access_token !== 'string' || !/^[A-Za-z0-9._~+\/-]+=*$/.test(data.access_token) || data.access_token.length > 16384 ||
          typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer' || !integer(data.expires_in, 60) || data.expires_in > 86400) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
      if (data.scope !== undefined && (typeof data.scope !== 'string' || this.#config.scopes.some(scope => !(data.scope as string).split(/\s+/).includes(scope)))) throw new QuranFoundationError('QF_SCOPE_REJECTED');
      this.#cached = { token: data.access_token, expiresAt: started + data.expires_in * 1000 };
      return data.access_token;
    })();
    this.#inflight = pending;
    void pending.finally(() => { if (this.#inflight === pending) this.#inflight = undefined; }).catch(() => {});
    return pending;
  }
  private async get(relative: string, maxBytes: number) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.token();
      const result = await this.send({ url: `${HOSTS[this.environment].content}${relative}`, method: 'GET', maxBytes,
        headers: { 'x-client-id': this.#config.clientId, 'x-auth-token': token, Accept: 'application/json', 'Accept-Encoding': 'identity', 'Cache-Control': 'no-store' } });
      if (result.status === 401) {
        if (this.#cached?.token === token) this.#cached = undefined;
        if (attempt === 0) continue;
        throw new QuranFoundationError('QF_AUTH_REJECTED');
      }
      if (result.status === 403) throw new QuranFoundationError('QF_PERMISSION_DENIED');
      if (result.status === 429) throw new QuranFoundationError('QF_RATE_LIMITED');
      if (result.status !== 200) throw new QuranFoundationError('QF_UPSTREAM_UNAVAILABLE');
      return result;
    }
    throw new QuranFoundationError('QF_AUTH_REJECTED');
  }
  async chapters() {
    const body = json(await this.get('/api/v4/chapters', 2 * 1024 * 1024));
    if (!Array.isArray(body.chapters) || body.chapters.length < 1 || body.chapters.length > 114) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
    const seen = new Set<number>();
    const chapters = body.chapters.map(value => {
      if (!isObject(value) || !integer(value.id) || value.id > 114 || seen.has(value.id) || !integer(value.verses_count) || value.verses_count > 286) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
      seen.add(value.id); return { id: value.id, versesCount: value.verses_count };
    });
    const full = chapters.length === 114 && chapters.reduce((sum, chapter) => sum + chapter.versesCount, 0) === 6236;
    const knownPrelivePartial = this.environment === 'prelive' && chapters.length === 2 &&
      chapters.some(chapter => chapter.id === 1 && chapter.versesCount === 7) && chapters.some(chapter => chapter.id === 2 && chapter.versesCount === 286);
    if (!full && !knownPrelivePartial) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
    return chapters;
  }
  async translationCatalog(language = 'en') {
    if (!/^[a-z]{2,3}(?:-[A-Za-z]{2,8})?$/.test(language)) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    const body = json(await this.get(`/api/v4/resources/translations?${new URLSearchParams({ language })}`, 2 * 1024 * 1024));
    if (!Array.isArray(body.translations) || body.translations.length > 2000) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
    const seen = new Set<number>();
    return body.translations.map(value => {
      if (!isObject(value) || !integer(value.id) || seen.has(value.id) || typeof value.name !== 'string' || value.name.length > 500 || typeof value.language_name !== 'string' || value.language_name.length > 80) throw new QuranFoundationError('QF_MALFORMED_RESPONSE');
      seen.add(value.id); return { id: value.id, name: value.name, languageName: value.language_name };
    });
  }
  syncBootstrap(resources = QF_RESOURCE_GROUPS.map(name => `${name}:*`).join(';')) {
    return this.sync(`/api/v4/resources/sync?${new URLSearchParams({ bootstrap: 'true', resources: canonicalQfResources(resources), per_page: '100' })}`);
  }
  syncChanges(resources: string, token: string) {
    if (typeof token !== 'string' || !token || token.length > 8192 || /[\u0000-\u001f\u007f]/.test(token)) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    return this.sync(`/api/v4/resources/sync?${new URLSearchParams({ sync_token: token, resources: canonicalQfResources(resources), per_page: '100' })}`);
  }
  nextSyncPage(relative: string) { return this.sync(validateQfRelativePath(relative, 'sync')); }
  private async sync(relative: string): Promise<QfSyncPage> {
    const response = await this.get(relative, 4 * 1024 * 1024); noStore(response);
    const value = json(response).sync;
    if (!isObject(value) || !integer(value.sync_until_sequence, 0) || typeof value.has_more !== 'boolean' || !Array.isArray(value.mutations) || value.mutations.length > 100 ||
        value.has_more && (typeof value.next_page_url !== 'string' || value.next_sync_token !== null) ||
        !value.has_more && (value.next_page_url !== null || typeof value.next_sync_token !== 'string' || !value.next_sync_token || value.next_sync_token.length > 8192 || /[\u0000-\u001f\u007f]/.test(value.next_sync_token))) throw new QuranFoundationError('QF_SYNC_SCHEMA');
    const next = value.has_more ? validateQfRelativePath(value.next_page_url, 'sync') : null;
    const types = ['RESOURCE_CREATE', 'RESOURCE_INVALIDATE', 'RESOURCE_DELETE', 'RESOURCE_UPDATE', 'ROW_CREATE', 'ROW_UPDATE', 'ROW_DELETE'];
    const mutations = value.mutations.map(item => {
      if (!isObject(item) || !integer(item.sequence, 0) || typeof item.type !== 'string' || !types.includes(item.type) || !group(item.resource_group) || !integer(item.resource_id) ||
          !(item.snapshot_url === null || typeof item.snapshot_url === 'string')) throw new QuranFoundationError('QF_SYNC_SCHEMA');
      const expected = `/api/v4/resources/snapshots/${item.resource_group}/${item.resource_id}`;
      if (item.snapshot_url !== null && validateQfRelativePath(item.snapshot_url, 'snapshot') !== expected) throw new QuranFoundationError('QF_PATH_REJECTED');
      return { sequence: item.sequence, type: item.type, resource_group: item.resource_group, resource_id: item.resource_id, snapshot_url: item.snapshot_url };
    });
    return { sync_until_sequence: value.sync_until_sequence, has_more: value.has_more, next_page_url: next,
      next_sync_token: value.has_more ? null : value.next_sync_token as string, mutations };
  }
  async snapshot(resourceGroup: QfResourceGroup, id: number): Promise<QfSnapshot> {
    if (!group(resourceGroup) || !integer(id) || resourceGroup === 'quran_core' && id !== 1) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    return this.snapshotFromPath(`/api/v4/resources/snapshots/${resourceGroup}/${id}`);
  }
  async snapshotFromPath(relative: string): Promise<QfSnapshot> {
    validateQfRelativePath(relative, 'snapshot');
    const [, resourceGroup, rawId] = /^\/api\/v4\/resources\/snapshots\/([a-z_]+)\/([1-9]\d*)$/.exec(relative)!;
    const response = await this.get(relative, 64 * 1024 * 1024); noStore(response);
    const value = json(response);
    if (value.schema_version !== 1 || value.resource_group !== resourceGroup || value.resource_id !== Number(rawId) ||
        !(value.resource_content_id === null || integer(value.resource_content_id)) || resourceGroup === 'quran_core' && value.resource_content_id !== null ||
        !integer(value.sync_sequence, 0) || !Array.isArray(value.records) || value.records.length > 200000 || value.records.some(item => !isObject(item))) throw new QuranFoundationError('QF_SNAPSHOT_SCHEMA');
    return value as QfSnapshot;
  }
}

export function parseQfCorpusWords(payload: string): Map<string, string> {
  if (Buffer.byteLength(payload) > 32 * 1024 * 1024 || !payload.includes('Quranic Arabic Corpus')) throw new QuranFoundationError('QF_CORPUS_INVALID');
  const arabic = new Map<string, string>();
  // The source's reversible Buckwalter alphabet is copied explicitly; no text normalization is applied.
  const letters: Record<string, string> = { "'": 'ء', '>': 'أ', '&': 'ؤ', '<': 'إ', '}': 'ئ', A: 'ا', b: 'ب', p: 'ة', t: 'ت', v: 'ث', j: 'ج', H: 'ح', x: 'خ', d: 'د', '*': 'ذ', r: 'ر', z: 'ز', s: 'س', $: 'ش', S: 'ص', D: 'ض', T: 'ط', Z: 'ظ', E: 'ع', g: 'غ', _: 'ـ', f: 'ف', q: 'ق', k: 'ك', l: 'ل', m: 'م', n: 'ن', h: 'ه', w: 'و', Y: 'ى', y: 'ي', F: 'ً', N: 'ٌ', K: 'ٍ', a: 'َ', u: 'ُ', i: 'ِ', '~': 'ّ', o: 'ْ', '^': 'ٓ', '#': 'ٔ', '`': 'ٰ', '{': 'ٱ', ':': 'ۜ', '@': '۟', '"': '۠', '[': 'ۢ', ';': 'ۣ', ',': 'ۥ', '.': 'ۦ', '!': 'ۨ', '-': '۪', '+': '۫', '%': '۬', ']': 'ۭ', ' ': ' ' };
  const segments = new Map<string, number>();
  const positions = new Map<string, Set<number>>();
  for (const line of payload.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('LOCATION\t')) continue;
    const match = /^\((\d+):(\d+):(\d+):(\d+)\)\t([^\t]*)\t[^\t]*\t.+$/.exec(line);
    if (!match) throw new QuranFoundationError('QF_CORPUS_INVALID');
    const [chapter, verse, position, segment] = match.slice(1, 5).map(Number);
    if (!integer(chapter) || chapter > 114 || !integer(verse) || verse > 286 || !integer(position) || position > 300 || !integer(segment) || segment > 30) throw new QuranFoundationError('QF_CORPUS_INVALID');
    const reference = `${chapter}:${verse}:${position}`;
    if (segment !== (segments.get(reference) ?? 0) + 1) throw new QuranFoundationError('QF_CORPUS_INVALID');
    segments.set(reference, segment);
    let word = '';
    for (const character of match[5]) { if (!(character in letters)) throw new QuranFoundationError('QF_CORPUS_INVALID'); word += letters[character]; }
    arabic.set(reference, (arabic.get(reference) ?? '') + word);
    const key = `${chapter}:${verse}`;
    if (!positions.has(key)) positions.set(key, new Set());
    positions.get(key)!.add(position);
  }
  if (!arabic.size) throw new QuranFoundationError('QF_CORPUS_INVALID');
  for (const values of positions.values()) if (Math.max(...values) !== values.size || !values.has(1)) throw new QuranFoundationError('QF_CORPUS_INVALID');
  return arabic;
}
export function verifyQfWordAlignment(corpus: string, core: QfSnapshot, mushaf: QfSnapshot) {
  if (core.resource_group !== 'quran_core' || core.resource_id !== 1 || mushaf.resource_group !== 'mushafs' || mushaf.resource_id !== 4 || core.schema_version !== 1 || mushaf.schema_version !== 1) throw new QuranFoundationError('QF_SNAPSHOT_SCHEMA');
  const words = parseQfCorpusWords(corpus);
  const mismatches: { reference: string; reason: string }[] = [];
  let mismatchCount = 0;
  const fail = (reference: string, reason: string) => { mismatchCount++; if (mismatches.length < 20) mismatches.push({ reference: /^\d{1,3}:\d{1,3}(?::\d{1,3})?$/.test(reference) ? reference : 'invalid', reason }); };
  const verses = new Map<number, string>(), chapters = new Set<number>(), coreWords = new Map<number, { reference: string; verseId: number; position: number }>();
  const coreReferences = new Set<string>(); let coreWordRecords = 0, matchedSourceWords = 0;
  const allWordIds = new Set<number>();
  for (const row of core.records) {
    if (row.record_type === 'chapter') { if (!integer(row.id) || row.id > 114 || chapters.has(row.id)) fail('invalid', 'invalid_chapter'); else chapters.add(row.id); }
    if (row.record_type === 'verse') {
      if (!integer(row.id) || !integer(row.chapter_id) || row.chapter_id > 114 || !integer(row.verse_number) || row.verse_number > 286 || row.verse_key !== `${row.chapter_id}:${row.verse_number}` || verses.has(row.id)) fail('invalid', 'invalid_verse');
      else verses.set(row.id, row.verse_key as string);
    }
  }
  for (const row of core.records) {
    if (row.record_type !== 'word') continue;
    coreWordRecords++;
    if (!integer(row.id) || allWordIds.has(row.id) || typeof row.char_type_name !== 'string' || !['word', 'end'].includes(row.char_type_name)) fail('invalid', 'invalid_core_word_identity');
    else allWordIds.add(row.id);
    if (row.char_type_name !== 'word') continue;
    const verse = integer(row.verse_id) ? verses.get(row.verse_id) : undefined;
    const reference = `${verse ?? 'invalid'}:${integer(row.position) ? row.position : 'invalid'}`;
    if (!integer(row.id) || !verse || !integer(row.position) || row.position > 300 || row.verse_key !== verse || row.location !== reference || coreWords.has(row.id) || coreReferences.has(reference)) { fail(reference, 'invalid_core_word'); continue; }
    if (!words.has(reference)) fail(reference, 'missing_corpus_word');
    coreWords.set(row.id, { reference, verseId: row.verse_id as number, position: row.position as number }); coreReferences.add(reference);
  }
  for (const reference of words.keys()) if (!coreReferences.has(reference)) fail(reference, 'missing_core_word');
  const seen = new Set<number>(); let mappedMushafWords = 0, matchedMushafWords = 0, mushafWords = 0, mushafMetadata = 0;
  for (const row of mushaf.records) {
    if (row.record_type === 'mushaf') { mushafMetadata++; if (row.id !== 4) fail('invalid', 'wrong_mushaf'); }
    if (row.record_type !== 'mushaf_word' || row.char_type_name !== 'word') continue;
    mushafWords++;
    const word = integer(row.word_id) ? coreWords.get(row.word_id) : undefined;
    if (!word || seen.has(row.word_id as number) || row.mushaf_id !== 4 || row.verse_id !== word.verseId || row.source_verse_id !== word.verseId || row.position_in_verse !== word.position || !integer(row.page_number) || !integer(row.line_number)) { fail(word?.reference ?? 'invalid', 'invalid_mushaf_word'); continue; }
    seen.add(row.word_id as number); mappedMushafWords++;
    const source = words.get(word.reference);
    if (source === undefined || typeof row.text !== 'string' || row.text.normalize('NFC') !== source.normalize('NFC')) fail(word.reference, 'source_text_mismatch');
    else { matchedSourceWords++; matchedMushafWords++; }
  }
  for (const [id, word] of coreWords) if (!seen.has(id)) fail(word.reference, 'missing_mushaf_word');
  const corpusVerses = new Set([...words.keys()].map(reference => reference.split(':').slice(0, 2).join(':'))).size;
  const complete = words.size === 77429 && corpusVerses === 6236 && chapters.size === 114 && verses.size === 6236 &&
    coreWordRecords === 83665 && allWordIds.size === coreWordRecords && coreWords.size === 77429 && mushafWords === 77429 && mushafMetadata === 1 && mappedMushafWords === words.size && matchedSourceWords === words.size && matchedMushafWords === words.size;
  return { ok: complete && mismatchCount === 0, complete, corpusWords: words.size, corpusVerses, coreWordRecords, coreWords: coreWords.size,
    coreVerses: verses.size, coreChapters: chapters.size, mushafWords, mappedMushafWords, matchedSourceWords, matchedMushafWords, mismatchCount, mismatches,
    sourceTextField: 'mushafs:4.mushaf_word.text', comparison: 'NFC exact Uthmani source Arabic; canonical word IDs and verse positions', glyphTextVerified: false, scanMappingVerified: false };
}
