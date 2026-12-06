import * as fs from 'fs/promises';
import path from 'path';
import dotenv from 'dotenv';
import { QuranFoundationClient, QuranFoundationError, QF_RESOURCE_GROUPS, qfConfigFromEnvironment, parseQfCorpusWords, verifyQfWordAlignment,
  type QfConfig, type QfResourceGroup } from '../study/quran_foundation.service.js';

type DoctorClient = Pick<QuranFoundationClient, 'chapters' | 'translationCatalog' | 'syncBootstrap' | 'nextSyncPage' | 'snapshotFromPath'>;
type DoctorDependencies = {
  clientFactory?: (config: QfConfig) => DoctorClient;
  readText?: (filename: string, maximumBytes: number) => Promise<string>;
};
async function readBounded(filename: string, maximumBytes: number) {
  const stat = await fs.stat(filename);
  if (!stat.isFile() || stat.size <= 0 || stat.size > maximumBytes) throw new Error('Invalid input file');
  const value = await fs.readFile(filename);
  if (value.byteLength > maximumBytes) throw new Error('Oversized input file');
  return value.toString('utf8');
}
function argumentsForDoctor(args: string[]) {
  let credentialsFile: string | undefined, corpusPath: string | undefined;
  let alignment = false, help = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (seen.has(item)) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
    seen.add(item);
    if (item === '--alignment') alignment = true;
    else if (item === '--help') help = true;
    else if (item === '--credentials-file' || item === '--corpus-path') {
      const value = args[++index];
      if (!value || value.startsWith('--') || value.length > 4096 || /[\u0000-\u001f]/.test(value)) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
      if (item === '--credentials-file') credentialsFile = value; else corpusPath = value;
    } else throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
  }
  if (!help && alignment !== !!corpusPath) throw new QuranFoundationError('QF_ARGUMENTS_INVALID');
  return { credentialsFile, corpusPath, alignment, help };
}

export async function runQuranFoundationDoctor(args: string[], env: Readonly<Record<string, string | undefined>> = process.env, dependencies: DoctorDependencies = {}): Promise<Record<string, unknown>> {
  try {
    const flags = argumentsForDoctor(args);
    if (flags.help) return { ok: true, mode: 'help', usage: 'check-quran-foundation [--credentials-file PATH] [--alignment --corpus-path PATH]',
      note: 'Read-only provider checks; no local content writes. Alignment never verifies the original scan pages.' };
    const readText = dependencies.readText ?? readBounded;
    const selected: Record<string, string | undefined> = {};
    const keys = ['QF_CLIENT_ID', 'QF_CLIENT_SECRET', 'QF_ENV', 'QF_SCOPES'];
    for (const key of keys) selected[key] = env[key];
    if (flags.credentialsFile) {
      try {
        const contents = await readText(flags.credentialsFile, 16384);
        if (Buffer.byteLength(contents) > 16384) throw new Error('Oversized input');
        const values = dotenv.parse(contents);
        for (const key of keys) if (Object.prototype.hasOwnProperty.call(values, key)) selected[key] = values[key];
      } catch { throw new QuranFoundationError('QF_CREDENTIAL_FILE_INVALID'); }
    }
    const config = qfConfigFromEnvironment(selected);
    let corpus: string | undefined;
    if (flags.corpusPath) {
      try { corpus = await readText(flags.corpusPath, 32 * 1024 * 1024); parseQfCorpusWords(corpus); }
      catch { throw new QuranFoundationError('QF_CORPUS_INVALID'); }
    }
    const client = dependencies.clientFactory?.(config) ?? new QuranFoundationClient(config);
    const chapters = await client.chapters();
    const translations = await client.translationCatalog();
    const resources = new Map<string, { group: QfResourceGroup; id: number; snapshot: string | null }>();
    const filter = QF_RESOURCE_GROUPS.map(name => flags.alignment && name === 'quran_core' ? 'quran_core:1' : flags.alignment && name === 'mushafs' ? 'mushafs:4' : `${name}:*`).join(';');
    let page = await client.syncBootstrap(filter);
    const seenPages = new Set<string>();
    let pages = 0, mutations = 0;
    for (;;) {
      pages++; mutations += page.mutations.length;
      if (pages > 100 || mutations > 10000) throw new QuranFoundationError('QF_SYNC_LIMIT');
      for (const mutation of page.mutations) {
        const key = `${mutation.resource_group}:${mutation.resource_id}`;
        if (mutation.type === 'RESOURCE_DELETE') resources.delete(key);
        else resources.set(key, { group: mutation.resource_group, id: mutation.resource_id, snapshot: mutation.snapshot_url });
      }
      if (!page.has_more) break;
      if (!page.next_page_url || seenPages.has(page.next_page_url)) throw new QuranFoundationError('QF_SYNC_LIMIT');
      seenPages.add(page.next_page_url);
      page = await client.nextSyncPage(page.next_page_url);
    }
    const result: Record<string, unknown> = { ok: true, environment: config.environment, mode: flags.alignment ? 'alignment' : 'metadata',
      counts: { chapters: chapters.length, canonicalVerses: chapters.reduce((sum, chapter) => sum + chapter.versesCount, 0), translations: translations.length, syncPages: pages, resources: resources.size },
      metadataCoverage: { status: chapters.length === 114 ? 'full_catalog' : 'prelive_partial', fullCatalog: chapters.length === 114, preliveDatasetLimited: config.environment === 'prelive', completeQuranDataVerified: false },
      resources: [...resources.values()].map(resource => ({ group: resource.group, id: resource.id, snapshotAvailable: resource.snapshot !== null })).sort((left, right) => left.group.localeCompare(right.group) || left.id - right.id),
      scanMappingVerified: false };
    if (flags.alignment) {
      const core = resources.get('quran_core:1'), mushaf = resources.get('mushafs:4');
      if (!core?.snapshot || !mushaf?.snapshot) return { ...result, ok: false, error: 'QF_ALIGNMENT_RESOURCE_MISSING',
        missingResources: [{ group: 'quran_core', id: 1, missing: !core?.snapshot }, { group: 'mushafs', id: 4, missing: !mushaf?.snapshot }].filter(item => item.missing).map(({ group, id }) => ({ group, id })) };
      const coverage = verifyQfWordAlignment(corpus!, await client.snapshotFromPath(core.snapshot), await client.snapshotFromPath(mushaf.snapshot));
      result.coverage = coverage;
      result.ok = coverage.ok;
      if (!coverage.ok) result.error = 'QF_ALIGNMENT_MISMATCH';
    }
    return result;
  } catch (error) {
    return { ok: false, error: error instanceof QuranFoundationError ? error.code : 'QF_TRANSPORT_FAILED' };
  }
}

if (['check-quran-foundation.js', 'check-quran-foundation.ts'].includes(path.basename(process.argv[1] ?? ''))) {
  void runQuranFoundationDoctor(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result));
    if (result.ok !== true) process.exitCode = 1;
  }).catch(() => { console.log(JSON.stringify({ ok: false, error: 'QF_TRANSPORT_FAILED' })); process.exitCode = 1; });
}
