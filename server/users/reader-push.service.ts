import { createECDH, createHash, ECDH, timingSafeEqual } from 'crypto';
import { Like, Repository } from 'typeorm';
import * as webPush from 'web-push';
import { AppSetting } from '../entities/app_setting.entity.js';
import { AppUser } from '../entities/app_user.entity.js';
import { HttpError } from '../errors.js';
import { prayerDateOffset, prayerEventsNear, prayerLocalDate, validatePrayerSettings, type PrayerEvent, type PrayerSettings } from './prayer-times.js';

const PREFIX = 'reader_push_secret_';
const PRAYER_PREFIX = 'reader_prayer_push_secret_';
type PrayerPushRecord = {
  version: 1; deviceId: string; tokenHash: string; instanceId: string;
  subscription: webPush.PushSubscription; settings: PrayerSettings;
  notBefore: number; deliveredIds: string[]; retryAfter?: number;
};
type PushRecord = {
  version: 1; deviceId: string; tokenHash: string; instanceId: string;
  subscription: webPush.PushSubscription; hour: number; minute: number;
  zone: string; language: string; notBeforeDate: string; lastSentDate?: string;
  retryAfter?: number;
};
type PushOptions = {
  publicKey?: string; privateKey?: string; subject?: string; now?: () => Date;
  send?: (subscription: webPush.PushSubscription, payload: string) => Promise<unknown>;
  sendPrayer?: (subscription: webPush.PushSubscription, payload: string, ttl: number) => Promise<unknown>;
};

export class ReaderPushService {
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private prayerRunning = false;
  private readonly now: () => Date;
  private readonly publicKey: string;
  private readonly privateKey: string;
  private readonly subject: string;
  private readonly send: NonNullable<PushOptions['send']>;
  private readonly sendPrayer: NonNullable<PushOptions['sendPrayer']>;

  constructor(private readonly settings: Repository<AppSetting>,
    private readonly users: Repository<AppUser>, options: PushOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.publicKey = options.publicKey ?? process.env.READER_PUSH_PUBLIC_KEY ?? '';
    this.privateKey = options.privateKey ?? process.env.READER_PUSH_PRIVATE_KEY ?? '';
    this.subject = options.subject ?? process.env.READER_PUSH_SUBJECT ?? '';
    this.send = options.send ?? ((subscription, payload) => webPush.sendNotification(subscription, payload, {
      TTL: 300, urgency: 'normal', timeout: 8000,
      vapidDetails: { subject: this.subject, publicKey: this.publicKey, privateKey: this.privateKey },
    }));
    this.sendPrayer = options.sendPrayer ?? ((subscription, payload, ttl) => webPush.sendNotification(subscription, payload, {
      TTL: ttl, urgency: 'high', timeout: 8000,
      vapidDetails: { subject: this.subject, publicKey: this.publicKey, privateKey: this.privateKey },
    }));
  }

  configuration() {
    let configured = false;
    try {
      if (/^[A-Za-z0-9_-]{87}$/.test(this.publicKey) && /^[A-Za-z0-9_-]{43}$/.test(this.privateKey) &&
          /^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(this.subject)) {
        const key = createECDH('prime256v1');
        key.setPrivateKey(Buffer.from(this.privateKey, 'base64url'));
        configured = key.getPublicKey().toString('base64url') === this.publicKey;
      }
    } catch { configured = false; }
    return { success: true, configured, publicKey: configured ? this.publicKey : null };
  }

  start() {
    if (!this.configuration().configured || this.timer) return;
    this.timer = setInterval(() => { void this.tick().catch(() => {}); }, 30_000);
    this.timer.unref();
  }

  startPrayer() {
    if (!this.configuration().configured || this.timer) return;
    this.timer = setInterval(() => { void this.tickPrayer().catch(() => {}); }, 30_000);
    this.timer.unref();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  async save(body: Record<string, unknown>, token?: string) {
    if (!this.configuration().configured) throw new HttpError(503, 'Background reminders are not configured on this server.');
    const identity = this.identity(body, token);
    const subscription = this.subscription(body.subscription);
    const hour = body.hour; const minute = body.minute;
    if (!Number.isInteger(hour) || Number(hour) < 0 || Number(hour) > 23 ||
        !Number.isInteger(minute) || Number(minute) < 0 || Number(minute) > 59) {
      throw new HttpError(400, 'Choose a valid reminder time.');
    }
    const zone = typeof body.zone === 'string' ? body.zone : '';
    try { if (!zone || zone.length > 100) throw new Error(); new Intl.DateTimeFormat('en', { timeZone: zone }).format(); }
    catch { throw new HttpError(400, 'Choose a valid time zone.'); }
    const key = this.key(identity.deviceId, identity.instanceId);
    return this.lock(key, async (repo) => {
      const previous = await repo.findOne({ where: { key } });
      await this.authorize(identity.deviceId, identity.tokenHash, previous);
      const local = this.localDate(this.now(), zone);
      const nextDate = local.minutes >= Number(hour) * 60 + Number(minute)
        ? this.followingDate(local.date) : local.date;
      const old = previous ? this.parse(previous.value) : null;
      const record: PushRecord = {
        version: 1, ...identity, subscription, hour: Number(hour), minute: Number(minute), zone,
        language: new Map([
          ['en', 'en'], ['english', 'en'], ['ur', 'ur'], ['urdu', 'ur'],
          ['ar', 'ar'], ['arabic', 'ar'], ['romanUrdu', 'romanUrdu'],
        ]).get(String(body.language)) ?? 'en',
        notBeforeDate: old && old.hour === Number(hour) && old.minute === Number(minute) && old.zone === zone
          ? old.notBeforeDate : nextDate,
        ...(old?.lastSentDate ? { lastSentDate: old.lastSentDate } : {}),
      };
      await repo.save(repo.create({ ...(previous ? { id: previous.id } : {}), key, value: JSON.stringify(record) }));
      return { success: true };
    });
  }

  async remove(body: Record<string, unknown>, token?: string) {
    const identity = this.identity(body, token);
    const key = this.key(identity.deviceId, identity.instanceId);
    return this.lock(key, async (repo) => {
      const row = await repo.findOne({ where: { key } });
      if (row) {
        const previous = this.parse(row.value);
        // A revoked credential may still remove its own old browser subscription.
        if (!previous || !this.equal(previous.tokenHash, identity.tokenHash)) {
          await this.authorize(identity.deviceId, identity.tokenHash, row);
        }
        await repo.delete({ id: row.id });
      }
      return { success: true };
    });
  }

  prayerConfiguration() {
    return { ...this.configuration(), prayerReminders: true };
  }

  async savePrayer(body: Record<string, unknown>, token?: string) {
    if (!this.configuration().configured) throw new HttpError(503, 'Background prayer reminders are not configured on this server.');
    const identity = this.identity(body, token);
    const subscription = this.subscription(body.subscription);
    const settings = validatePrayerSettings(body.settings);
    if (body.language !== undefined && (typeof body.language !== 'string' || !['en', 'ur', 'ar'].includes(body.language))) {
      throw new HttpError(400, 'Choose a valid prayer reminder language.');
    }
    if (body.language !== undefined) settings.language = body.language as PrayerSettings['language'];
    const key = this.prayerKey(identity.deviceId, identity.instanceId);
    return this.lock(key, async (repo) => {
      const previous = await repo.findOne({ where: { key } });
      await this.authorizePrayer(identity.deviceId, identity.tokenHash, previous);
      const old = previous ? this.parsePrayer(previous.value) : null;
      const now = this.now().getTime();
      const record: PrayerPushRecord = {
        version: 1, ...identity, subscription, settings, notBefore: now,
        deliveredIds: this.recentPrayerIds(old?.deliveredIds ?? [], now, settings.location.zone),
      };
      await repo.save(repo.create({ ...(previous ? { id: previous.id } : {}), key, value: JSON.stringify(record) }));
      return { success: true };
    });
  }

  async removePrayer(body: Record<string, unknown>, token?: string) {
    const identity = this.identity(body, token);
    const key = this.prayerKey(identity.deviceId, identity.instanceId);
    return this.lock(key, async (repo) => {
      const row = await repo.findOne({ where: { key } });
      if (row) {
        const previous = this.parsePrayer(row.value);
        if (!previous || !this.equal(previous.tokenHash, identity.tokenHash)) {
          await this.authorizePrayer(identity.deviceId, identity.tokenHash, row);
        }
        await repo.delete({ id: row.id });
      }
      return { success: true };
    });
  }

  async tickPrayer() {
    if (this.prayerRunning || !this.configuration().configured) return;
    this.prayerRunning = true;
    try {
      const rows = await this.settings.find({ where: { key: Like(`${PRAYER_PREFIX}%`) } });
      for (const row of rows) {
        if (row.key.startsWith(PRAYER_PREFIX)) await this.deliverPrayer(row.key).catch(() => {});
      }
    } finally { this.prayerRunning = false; }
  }

  private async deliverPrayer(key: string) {
    await this.lock(key, async (repo) => {
      const row = await repo.findOne({ where: { key } });
      if (!row) return;
      const record = this.parsePrayer(row.value);
      if (!record || key !== this.prayerKey(record.deviceId, record.instanceId)) return;
      const now = this.now().getTime();
      if (!record.settings.enabled || (record.retryAfter ?? 0) > now) return;
      if (!await this.ownerHashMatches(record.deviceId, record.tokenHash)) {
        await repo.delete({ id: row.id }); return;
      }
      record.deliveredIds = this.recentPrayerIds(record.deliveredIds, now, record.settings.location.zone);
      const events = prayerEventsNear(record.settings, now).filter((event) =>
        event.at >= record.notBefore && event.at <= now && now - event.at <= 120_000 && !record.deliveredIds.includes(event.id));
      let changed = false;
      for (const event of events) {
        const sendAt = this.now().getTime();
        if (sendAt - event.at > 120_000) continue;
        try {
          const message = this.prayerMessage(record.settings.language, event);
          const ttl = Math.max(1, Math.min(90, Math.ceil((event.at + 120_000 - sendAt) / 1000)));
          await this.sendPrayer(record.subscription, JSON.stringify({
            ...message, tag: `quran-prayer-${createHash('sha256').update(event.id).digest('hex').slice(0, 32)}`,
            eventId: event.id, kind: event.kind, prayer: event.prayer, atUtcMs: event.at, instanceId: record.instanceId,
            expiresAt: event.at + 120_000, silent: event.silent,
          }), ttl);
          record.deliveredIds.push(event.id);
          record.deliveredIds = record.deliveredIds.slice(-200);
          delete record.retryAfter;
          changed = true;
        } catch (error) {
          const code = (error as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) { await repo.delete({ id: row.id }); return; }
          record.retryAfter = sendAt + 30_000;
          changed = true;
          break;
        }
      }
      if (changed) {
        row.value = JSON.stringify(record);
        await repo.save(row);
      }
    });
  }

  private recentPrayerIds(ids: string[], at: number, zone: string) {
    const first = prayerDateOffset(prayerLocalDate(at, zone), -9);
    return [...new Set(ids)].filter((id) => id.slice(0, 10) >= first).slice(-200);
  }

  private prayerMessage(language: string, event: PrayerEvent) {
    const names = {
      en: { fajr: 'Fajr', dhuhr: 'Dhuhr', asr: 'Asr', maghrib: 'Maghrib', isha: 'Isha', custom: event.label },
      ur: { fajr: 'فجر', dhuhr: 'ظہر', asr: 'عصر', maghrib: 'مغرب', isha: 'عشاء', custom: event.label },
      ar: { fajr: 'الفجر', dhuhr: 'الظهر', asr: 'العصر', maghrib: 'المغرب', isha: 'العشاء', custom: event.label },
    };
    const name = (names[language as keyof typeof names] ?? names.en)[event.prayer];
    if (event.kind === 'custom') return { title: language === 'ur' ? 'نماز کی یاد دہانی' : language === 'ar' ? 'تذكير بالصلاة' : 'Prayer reminder', body: event.label };
    if (language === 'ur') return {
      title: event.kind === 'before' ? `${name} کی نماز قریب ہے` : event.kind === 'jamaat' ? `${name} کی جماعت` : `${name} کا وقت`,
      body: event.kind === 'before' ? `${event.beforeMinutes} منٹ بعد نماز کا وقت ہے۔` : 'اپنی نماز کی یاد دہانی کے لیے قرآن ریڈر کھولیں۔',
    };
    if (language === 'ar') return {
      title: event.kind === 'before' ? `اقترب وقت صلاة ${name}` : event.kind === 'jamaat' ? `جماعة ${name}` : `حان وقت صلاة ${name}`,
      body: event.kind === 'before' ? `بقي ${event.beforeMinutes} دقيقة على وقت الصلاة.` : 'افتح قارئ القرآن لعرض تذكير الصلاة.',
    };
    return {
      title: event.kind === 'before' ? `${name} in ${event.beforeMinutes} minutes` : event.kind === 'jamaat' ? `${name} Jamaat reminder` : `Time for ${name}`,
      body: event.kind === 'before' ? 'Prayer time is approaching.' : 'Open Quran Reader to view your prayer reminder.',
    };
  }

  private parsePrayer(value: string): PrayerPushRecord | null {
    try {
      const record = JSON.parse(value) as PrayerPushRecord;
      if (record.version !== 1 || !/^[a-f0-9]{64}$/.test(record.tokenHash) ||
          !/^reader_[a-z0-9_-]{32}$/.test(record.deviceId) || !/^[A-Za-z0-9_-]{32}$/.test(record.instanceId) ||
          !Number.isSafeInteger(record.notBefore) || record.notBefore < 0 ||
          !Array.isArray(record.deliveredIds) || record.deliveredIds.length > 200 ||
          record.deliveredIds.some((id) => typeof id !== 'string' || !/^\d{4}-\d{2}-\d{2}:(?:(?:fajr|dhuhr|asr|maghrib|isha):(?:adhan|before|jamaat)|custom:[A-Za-z0-9_-]{1,40})$/.test(id)) ||
          (record.retryAfter !== undefined && (!Number.isSafeInteger(record.retryAfter) || record.retryAfter < 0))) return null;
      record.settings = validatePrayerSettings(record.settings);
      record.subscription = this.subscription(record.subscription);
      return record;
    } catch { return null; }
  }

  private async authorizePrayer(deviceId: string, hash: string, row: AppSetting | null) {
    if (!await this.ownerHashMatches(deviceId, hash)) throw new HttpError(401, 'Reader authorization is invalid.');
    if (row) {
      const previous = this.parsePrayer(row.value);
      if (!previous) throw new HttpError(409, 'Prayer reminder settings need to be reset.');
      if (!this.equal(previous.tokenHash, hash) && (await this.users.find({ where: { deviceId } })).length !== 1) {
        throw new HttpError(401, 'Reader authorization is invalid.');
      }
    }
  }

  private prayerKey(deviceId: string, instanceId: string) {
    return PRAYER_PREFIX + createHash('sha256').update(`${deviceId}:${instanceId}`).digest('hex');
  }

  async tick() {
    if (this.running || !this.configuration().configured) return;
    this.running = true;
    try {
      // Each row has its own DB lock, including when multiple app processes run.
      const rows = await this.settings.find({ where: { key: Like(`${PREFIX}%`) } });
      for (const row of rows) await this.deliver(row.key).catch(() => {});
      await this.tickPrayer();
    } finally { this.running = false; }
  }

  private async deliver(key: string) {
    await this.lock(key, async (repo) => {
      const row = await repo.findOne({ where: { key } });
      if (!row) return;
      const record = this.parse(row.value);
      if (!record || key !== this.key(record.deviceId, record.instanceId)) return;
      const now = this.now();
      const local = this.localDate(now, record.zone);
      if (local.date < record.notBeforeDate || record.lastSentDate === local.date ||
          local.minutes < record.hour * 60 + record.minute || (record.retryAfter ?? 0) > now.getTime()) return;
      if (!await this.ownerHashMatches(record.deviceId, record.tokenHash)) {
        await repo.delete({ id: row.id }); return;
      }
      const text = this.message(record.language);
      try {
        await this.send(record.subscription, JSON.stringify({ ...text, tag: `quran-reading-${local.date}` }));
        record.lastSentDate = local.date;
        delete record.retryAfter;
      } catch (error) {
        const code = (error as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) { await repo.delete({ id: row.id }); return; }
        record.retryAfter = now.getTime() + 300_000;
      }
      row.value = JSON.stringify(record);
      await repo.save(row);
    });
  }

  private message(language: string) {
    if (language === 'ar') return { title: 'حان وقت القرآن', body: 'اقرأ بضع صفحات وراجع ما حفظته.' };
    if (language === 'ur') return { title: 'قرآن پڑھنے کا وقت', body: 'چند صفحات پڑھیں اور اپنے حفظ کی دہرائی کریں۔' };
    if (language === 'romanUrdu') return { title: 'Quran parhne ka waqt', body: 'Chand safhay parhein aur apne Hifz ki dohrayi karein.' };
    return { title: 'Time for Quran', body: 'Read a few pages and revisit your Hifz revision queue.' };
  }

  private parse(value: string): PushRecord | null {
    try {
      const record = JSON.parse(value) as PushRecord;
      if (record.version !== 1 || !/^[a-f0-9]{64}$/.test(record.tokenHash) ||
          !Number.isInteger(record.hour) || record.hour < 0 || record.hour > 23 ||
          !Number.isInteger(record.minute) || record.minute < 0 || record.minute > 59 ||
          !/^\d{4}-\d{2}-\d{2}$/.test(record.notBeforeDate)) return null;
      this.subscription(record.subscription);
      this.localDate(this.now(), record.zone);
      return record;
    } catch { return null; }
  }

  private identity(body: Record<string, unknown>, token?: string) {
    const deviceId = body.deviceId; const instanceId = body.instanceId;
    if (typeof deviceId !== 'string' || !/^reader_[a-z0-9_-]{32}$/.test(deviceId) ||
        typeof instanceId !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(instanceId)) {
      throw new HttpError(400, 'A valid reader reminder identity is required.');
    }
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new HttpError(401, 'Reader authorization is required.');
    return { deviceId, instanceId, tokenHash: createHash('sha256').update(token).digest('hex') };
  }

  private subscription(value: unknown): webPush.PushSubscription {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'A valid browser subscription is required.');
    const item = value as webPush.PushSubscription;
    if (typeof item.endpoint !== 'string' || !item.keys || typeof item.keys !== 'object' || Array.isArray(item.keys) ||
        typeof item.keys.p256dh !== 'string' || typeof item.keys.auth !== 'string') {
      throw new HttpError(400, 'Invalid push subscription.');
    }
    let endpoint: URL;
    try { endpoint = new URL(item.endpoint); } catch { throw new HttpError(400, 'Invalid push endpoint.'); }
    const allowed = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com'];
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password ||
        !allowed.includes(endpoint.hostname) || endpoint.hash || item.endpoint.length > 4096 ||
        !item.keys || !/^[A-Za-z0-9_-]{87}={0,1}$/.test(item.keys.p256dh) ||
        !/^[A-Za-z0-9_-]{22}={0,2}$/.test(item.keys.auth)) {
      throw new HttpError(400, 'Invalid push subscription.');
    }
    try {
      const decoded = Buffer.from(item.keys.p256dh, 'base64url');
      if (decoded.length !== 65 || decoded[0] !== 4 || Buffer.from(item.keys.auth, 'base64url').length !== 16) throw new Error();
      ECDH.convertKey(decoded, 'prime256v1');
    } catch { throw new HttpError(400, 'Invalid push subscription keys.'); }
    return { endpoint: item.endpoint, keys: { p256dh: item.keys.p256dh, auth: item.keys.auth } };
  }

  private async authorize(deviceId: string, hash: string, row: AppSetting | null) {
    if (!await this.ownerHashMatches(deviceId, hash)) throw new HttpError(401, 'Reader authorization is invalid.');
    if (row) {
      const record = this.parse(row.value);
      if (!record) throw new HttpError(409, 'Reminder settings need to be reset.');
      if (!this.equal(record.tokenHash, hash)) {
        const owners = await this.users.find({ where: { deviceId } });
        if (owners.length !== 1) throw new HttpError(401, 'Reader authorization is invalid.');
      }
    }
  }

  private async ownerHashMatches(deviceId: string, hash: string) {
    const owners = await this.users.find({ where: { deviceId } });
    if (owners.length === 0) return true; // A reminder does not upload the reader's notes/bookmarks.
    if (owners.length !== 1 || !owners[0].active) return false;
    try {
      const auth = JSON.parse(owners[0].syncPayloadJson ?? '{}').__readerSyncAuth;
      return auth?.version === 1 && this.equal(auth.tokenHash, hash);
    } catch { return false; }
  }

  private equal(a: unknown, b: string) {
    return typeof a === 'string' && /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  }
  private key(deviceId: string, instanceId: string) { return PREFIX + createHash('sha256').update(`${deviceId}:${instanceId}`).digest('hex'); }
  private localDate(date: Date, zone: string) {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    const get = (type: string) => parts.find((part) => part.type === type)!.value;
    return { date: `${get('year')}-${get('month')}-${get('day')}`, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
  }
  private followingDate(date: string) { const next = new Date(`${date}T12:00:00Z`); next.setUTCDate(next.getUTCDate() + 1); return next.toISOString().slice(0, 10); }

  private async lock<T>(key: string, run: (repo: Repository<AppSetting>) => Promise<T>): Promise<T> {
    const runner = this.settings.manager.connection.createQueryRunner();
    const lockName = 'quran-push:' + createHash('sha256').update(key).digest('hex').slice(0, 48);
    await runner.connect();
    let acquired = false;
    try {
      const result = await runner.query('SELECT GET_LOCK(?, 5) AS acquired', [lockName]);
      acquired = Number(result[0]?.acquired) === 1;
      if (!acquired) throw new HttpError(503, 'Reminder settings are busy. Try again.');
      return await run(runner.manager.getRepository(AppSetting));
    } finally {
      try { if (acquired) await runner.query('SELECT RELEASE_LOCK(?) AS released', [lockName]); }
      finally { await runner.release(); }
    }
  }
}
