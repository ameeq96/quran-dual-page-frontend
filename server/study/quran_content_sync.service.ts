import { createHash } from 'node:crypto';
import { QuranFoundationClient, qfConfigFromEnvironment, type QfSnapshot } from './quran_foundation.service.js';

// The reader follows two translations and chapter audio, never quran_core, words or page images.
const lengths = [7,286,200,176,120,165,206,75,129,109,123,111,43,52,99,128,111,110,98,135,112,78,118,64,77,227,93,88,69,60,34,30,73,54,45,83,182,88,75,85,54,53,89,59,37,35,38,29,18,45,60,49,62,55,78,96,29,22,24,13,14,11,11,18,12,12,30,52,52,44,28,28,20,56,40,31,50,40,46,42,29,19,36,25,22,17,19,26,30,20,15,21,11,8,8,19,5,8,8,11,11,8,3,9,5,4,7,3,6,3,5,4,5,6];
const keys = new Set(lengths.flatMap((count, i) => Array.from({length: count}, (_, j) => `${i+1}:${j+1}`)));
const hour = 3600000;
type Group = 'translations' | 'chapter_recitations';
type ReaderData = Record<string, Record<string, string>>;
type Source = Pick<QuranFoundationClient, 'syncBootstrap' | 'syncChanges' | 'nextSyncPage' | 'snapshot'>;

function project(snapshot: QfSnapshot, group: Group, id: number) {
  if (snapshot.resource_group !== group || snapshot.resource_id !== id) throw Error('Unexpected resource');
  const rows: Record<string, string> = {};
  for (const row of snapshot.records) {
    if (group === 'translations') {
      const key = row.verse_key;
      if (typeof key !== 'string' || !keys.has(key) || key in rows || row.resource_content_id !== id ||
          typeof row.text !== 'string' || !row.text.trim() || !Array.isArray(row.foot_notes)) throw Error('Invalid translation');
      const notes = row.foot_notes.map(note => {
        if (!note || typeof note.text !== 'string' || !note.text.trim()) throw Error('Unknown footnote format');
        return note.text;
      });
      rows[key] = [row.text, ...notes].join('\n');
    } else if (row.record_type === 'chapter_audio_file') {
      const chapter = row.chapter_id;
      if (row.audio_recitation_id !== id || typeof chapter !== 'number' || !Number.isInteger(chapter) ||
          chapter < 1 || chapter > 114 || chapter in rows || typeof row.audio_url !== 'string') throw Error('Invalid chapter audio');
      const url = new URL(row.audio_url);
      if (url.protocol !== 'https:' || url.username || url.password || url.port ||
          !['quranicaudio.com','download.quranicaudio.com','audio.qurancdn.com','verses.quran.com','verses.quran.foundation'].includes(url.hostname)) throw Error('Unknown audio source');
      rows[chapter] = row.audio_url;
    }
  }
  if (group === 'translations' && Object.keys(rows).length !== 6236) throw Error('Incomplete translation');
  return rows;
}

export class ReaderSync {
  private token?: string;
  private state?: { version: string; data: ReaderData; checked: number };
  private pending?: Promise<void>;
  private retryAt = 0;
  private readonly filter: string;
  constructor(private source: Source, private group: Group, private now = Date.now) {
    this.filter = group === 'translations' ? 'translations:84,97' : 'chapter_recitations:*';
  }
  async current() {
    if (!this.state || this.now() - this.state.checked >= 72 * hour) {
      if (!this.pending && this.now() >= this.retryAt) {
        this.pending = this.refresh().catch(error => {
          this.retryAt = this.now() + hour;
          console.warn('Reader sync unavailable:', this.group, error?.code || 'validation or network');
        }).finally(() => { this.pending = undefined; });
      }
      await this.pending;
    }
    if (!this.state || this.now() - this.state.checked >= 7 * 24 * hour) return undefined;
    return this.state;
  }
  private async refresh() {
    const data: ReaderData = { ...this.state?.data };
    let page = this.token ? await this.source.syncChanges(this.filter, this.token) : await this.source.syncBootstrap(this.filter);
    const changes = new Map<number, boolean>();
    const seen = new Set<string>();
    const cutoff = page.sync_until_sequence;
    for (;;) {
      if (page.sync_until_sequence !== cutoff) throw Error('Inconsistent pagination');
      for (const change of page.mutations) {
        const id = change.resource_id;
        if (change.resource_group !== this.group || (this.group === 'translations' && id !== 84 && id !== 97)) throw Error('Unexpected resource');
        if (change.type !== 'RESOURCE_UPDATE' || !data[id]) changes.set(id, change.type !== 'RESOURCE_DELETE');
      }
      if (!page.has_more) break;
      const next = page.next_page_url;
      if (!next || seen.has(next) || seen.size >= 500) throw Error('Invalid pagination');
      seen.add(next);
      page = await this.source.nextSyncPage(next);
    }
    if (!page.next_sync_token) throw Error('Missing checkpoint');
    // Re-read each changed resource once, including row and footnote changes.
    for (const [id, present] of changes) {
      if (!present) {
        if (this.group === 'translations') throw Error('Translation withdrawn: review required');
        data[id] = {};
      } else {
        data[id] = project(await this.source.snapshot(this.group, id), this.group, id);
      }
    }
    if (this.group === 'translations' ? !data[84] || !data[97] : !Object.keys(data).length) throw Error('Missing resources');
    const version = createHash('sha256').update(JSON.stringify(data)).digest('hex');
    this.state = { data, version, checked: this.now() };
    this.token = page.next_sync_token;
  }
}

export function startReaderSync() {
  if (process.env.QF_ENV !== 'production' || !process.env.QF_CLIENT_ID || !process.env.QF_CLIENT_SECRET) return;
  try {
    const config = qfConfigFromEnvironment();
    const client = new QuranFoundationClient(config, { timeoutMs: 30000 });
    const services = { audio: new ReaderSync(client, 'chapter_recitations') };
    const tick = () => { for (const service of Object.values(services)) void service.current(); };
    tick();
    setInterval(tick, hour).unref();
    return services;
  } catch {
    console.warn('Reader sync configuration unavailable');
    return;
  }
}
