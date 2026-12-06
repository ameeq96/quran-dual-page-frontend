import type { QueryRunner } from 'typeorm';
import { LessThanOrEqual, Not } from 'typeorm';
import { ReaderUstadSubmission } from '../entities/reader_ustad_submission.entity.js';
import { HttpError } from '../errors.js';
import { DiskUstadPrivateStorage, normalizeUstadMime, type UstadPrivateStorage } from './reader_ustad_private_storage.js';
import { ReaderUstadService, USTAD_LIMITS, requireUstadId, ustadBody, ustadId, ustadOperation, type UstadActor } from './reader_ustad.service.js';

export type UstadUploadLease = {
  runner: QueryRunner; actor: UstadActor; row: ReaderUstadSubmission; replay: boolean;
  tempKey: string; tempPath: string; finished: boolean; promoted: boolean; released: boolean;
  abort?: () => void;
  finishing?: Promise<UstadSubmissionReceipt>;
  releasing?: Promise<void>;
};
type UstadSubmissionReceipt = { success: true; submission: ReturnType<ReaderUstadService['submissionView']> };

export class ReaderUstadAudioService {
  private timer?: ReturnType<typeof setInterval>;
  private cleaning = false;
  private lastCleanupAt = -Infinity;
  private readonly leases = new Set<UstadUploadLease>();
  private preparing = 0;
  constructor(readonly lessons: ReaderUstadService, readonly storage: UstadPrivateStorage = new DiskUstadPrivateStorage()) {}

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.cleanup().catch(() => {}); }, 60000);
    this.timer.unref();
    void this.cleanup().catch(() => {});
  }
  dispose() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const lease of this.leases) lease.abort?.();
  }
  cancelPendingLink(id: string) {
    for (const lease of this.leases) if (lease.row.linkId === id && !lease.finished) lease.abort?.();
  }
  private lockName(studentId: number) { return `quran-ustad-student-${studentId}`; }
  private async releaseNamedLock(runner: QueryRunner, name: string) {
    try { await runner.query('SELECT RELEASE_LOCK(?) AS released', [name]); }
    catch (error) {
      (runner as QueryRunner & { databaseConnection?: { destroy?: () => void } }).databaseConnection?.destroy?.();
      throw error;
    }
  }
  private async releaseRunner(runner: QueryRunner, studentId: number) {
    try { await this.releaseNamedLock(runner, this.lockName(studentId)); }
    finally { await runner.release(); }
  }
  async reserve(actor: UstadActor, assignmentId: unknown, payload: unknown, rawMime: string): Promise<UstadUploadLease> {
    const input = ustadBody(payload, ['clientUploadId', 'durationMillis']);
    const clientUploadId = requireUstadId(input.clientUploadId);
    const durationMillis = typeof input.durationMillis === 'string' && /^[1-9]\d{0,4}$/.test(input.durationMillis) ? Number(input.durationMillis) : NaN;
    const mimeType = normalizeUstadMime(rawMime);
    if (!Number.isInteger(durationMillis) || durationMillis < 1 || durationMillis > USTAD_LIMITS.maxClipMillis || !mimeType) {
      throw new HttpError(400, 'Choose a supported recording of at most 60 seconds. The duration is reported by your device.');
    }
    if (this.leases.size + this.preparing >= 4) throw new HttpError(503, 'Recording uploads are busy. Try again shortly.');
    this.preparing++;
    let preparing = true;
    try { return await ustadOperation(async () => {
      const runner = this.lessons.data.createQueryRunner();
      let locked = false;
      let lease: UstadUploadLease | undefined;
      try {
        await runner.connect();
        const result = await runner.query('SELECT GET_LOCK(?, 0) AS acquired', [this.lockName(actor.userId)]);
        if (Number(result[0]?.acquired) !== 1) throw new HttpError(409, 'Finish the current recording upload first.');
        locked = true;
        if (this.leases.size >= 4) throw new HttpError(503, 'Recording uploads are busy. Try again shortly.');
        const { row: assignment, link } = await this.lessons.assignmentFor(actor, assignmentId, 'student', true, runner.manager);
        const repo = runner.manager.getRepository(ReaderUstadSubmission);
        let row = await repo.findOne({ where: { studentId: actor.userId, clientUploadId } });
        if (row && (row.assignmentId !== assignment.id || row.durationMillis !== durationMillis || row.mimeType !== mimeType)) {
          throw new HttpError(409, 'This upload identifier was used for a different recording.');
        }
        const replay = !!row && row.state === 'ready';
        if (row && !replay && !(row.state === 'deleted' && row.sha256 === null)) {
          throw new HttpError(409, 'This upload is pending, cancelled or deleted. Refresh before trying again.');
        }
        if (replay && row!.expiresAt.getTime() <= this.lessons.now().getTime()) throw new HttpError(409, 'This recording has expired.');
        const key = ustadId();
        if (!replay) {
          const used = Number(await repo.sum('bytes', { studentId: actor.userId, state: Not('deleted') }) ?? 0);
          if (used + USTAD_LIMITS.maxClipBytes > USTAD_LIMITS.studentQuotaBytes) throw new HttpError(413, 'Your 100 MiB recording quota is full. Delete an older recording first.');
          if (await repo.count({ where: { studentId: actor.userId, state: Not('deleted') } }) >= 1000) throw new HttpError(429, 'Delete an older recording first.');
          row = await repo.save(repo.create({ id: row?.id ?? ustadId(), assignmentId: assignment.id, linkId: link.id,
            studentId: actor.userId, clientUploadId, storageKey: key, pendingStorageKey: null, pendingAt: null,
            mimeType, bytes: USTAD_LIMITS.maxClipBytes, durationMillis, sha256: null, state: 'uploading',
            feedbackStatus: 'pending', feedbackNote: '', createdAt: this.lessons.now(),
            expiresAt: new Date(this.lessons.now().getTime() + USTAD_LIMITS.retentionDays * 86400000), reviewedAt: null }));
        } else {
          if (row!.pendingStorageKey) { await this.storage.remove(row!.pendingStorageKey); }
          await repo.update({ id: row!.id }, { pendingStorageKey: key, pendingAt: this.lessons.now() });
        }
        lease = { runner, actor, row: row!, replay, tempKey: key, tempPath: '', finished: false, promoted: false, released: false };
        this.leases.add(lease);
        this.preparing--; preparing = false;
        lease.tempPath = await this.storage.prepare(key);
        return lease;
      } catch (error) {
        if (lease) await this.release(lease);
        else if (locked) await this.releaseRunner(runner, actor.userId);
        else await runner.release();
        throw error;
      }
    }); } finally { if (preparing) this.preparing--; }
  }
  finish(lease: UstadUploadLease, authorizeAgain: () => Promise<UstadActor>): Promise<UstadSubmissionReceipt> {
    if (lease.released) return Promise.reject(new HttpError(409, 'This recording upload was cancelled.'));
    lease.finishing ??= this.finishUpload(lease, authorizeAgain);
    return lease.finishing;
  }
  private async finishUpload(lease: UstadUploadLease, authorizeAgain: () => Promise<UstadActor>): Promise<UstadSubmissionReceipt> {
    return ustadOperation(async () => {
      const actual = await this.storage.inspect(lease.tempKey);
      if (!Number.isSafeInteger(actual.bytes) || actual.bytes <= 0 || actual.bytes > USTAD_LIMITS.maxClipBytes || !/^[a-f0-9]{64}$/.test(actual.sha256)) {
        throw new HttpError(413, 'Choose a recording of at most 8 MiB.');
      }
      if (actual.mimeType !== lease.row.mimeType) throw new HttpError(400, 'The audio container does not match its declared type.');
      if ((await authorizeAgain()).userId !== lease.actor.userId) throw new HttpError(401, 'The reader account changed before upload completed.');
      const result = await this.lessons.data.transaction(async (manager) => {
        await this.lessons.assignmentFor(lease.actor, lease.row.assignmentId, 'student', true, manager);
        const repo = manager.getRepository(ReaderUstadSubmission);
        const row = await repo.findOne({ where: { id: lease.row.id }, lock: { mode: 'pessimistic_write' } });
        if (!row || row.expiresAt.getTime() <= this.lessons.now().getTime()) throw new HttpError(409, 'This upload is no longer available.');
        if (lease.replay) {
          if (row.state !== 'ready' || row.sha256 !== actual.sha256 || row.bytes !== actual.bytes) throw new HttpError(409, 'This upload identifier was used for different audio.');
          await this.storage.audioPath(row.storageKey, row.bytes);
          return { success: true as const, submission: this.lessons.submissionView(row) };
        }
        if (row.state !== 'uploading') throw new HttpError(409, 'This upload was cancelled.');
        await this.storage.promote(lease.tempKey);
        lease.promoted = true;
        row.bytes = actual.bytes; row.sha256 = actual.sha256; row.state = 'ready';
        await repo.update({ id: row.id, state: 'uploading' }, { bytes: row.bytes, sha256: row.sha256, state: 'ready' });
        return { success: true as const, submission: this.lessons.submissionView(row) };
      });
      lease.finished = true;
      return result;
    });
  }
  release(lease: UstadUploadLease): Promise<void> {
    if (lease.releasing) return lease.releasing;
    lease.released = true;
    lease.releasing = this.releaseUpload(lease);
    return lease.releasing;
  }
  private async releaseUpload(lease: UstadUploadLease) {
    await lease.finishing?.catch(() => {});
    try {
      const repo = lease.runner.manager.getRepository(ReaderUstadSubmission);
      if (lease.replay) {
        await this.storage.remove(lease.tempKey);
        await repo.update({ id: lease.row.id, pendingStorageKey: lease.tempKey }, { pendingStorageKey: null, pendingAt: null });
      } else if (!lease.finished) {
        const current = lease.promoted ? await repo.findOne({ where: { id: lease.row.id } }) : null;
        if (current?.state !== 'ready') {
          await repo.update({ id: lease.row.id, state: Not('ready') }, { state: 'deleting' });
          await this.storage.remove(lease.tempKey);
          await repo.update({ id: lease.row.id, state: 'deleting' }, { state: 'deleted' });
        }
      }
    } catch {
      // Durable row keys remain available to the next bounded cleanup pass.
    } finally {
      this.leases.delete(lease);
      await this.releaseRunner(lease.runner, lease.actor.userId);
    }
  }
  async audio(actor: UstadActor, id: unknown) {
    return ustadOperation(async () => {
      const { submission } = await this.lessons.submissionFor(actor, id);
      if (submission.state !== 'ready' || submission.expiresAt.getTime() <= this.lessons.now().getTime()) throw new HttpError(404, 'Recording unavailable or expired.');
      return { path: await this.storage.audioPath(submission.storageKey, submission.bytes), mimeType: submission.mimeType, bytes: submission.bytes };
    });
  }
  async cleanup(force = false) {
    if (this.cleaning || !force && this.lessons.now().getTime() - this.lastCleanupAt < 60000) return 0;
    this.cleaning = true;
    this.lastCleanupAt = this.lessons.now().getTime();
    const runner = this.lessons.data.createQueryRunner();
    let locked = false;
    try {
      await runner.connect();
      const result = await runner.query('SELECT GET_LOCK(?, 0) AS acquired', ['quran-ustad-cleanup-v1']);
      if (Number(result[0]?.acquired) !== 1) return 0;
      locked = true;
      const repo = runner.manager.getRepository(ReaderUstadSubmission);
      const stale = new Date(this.lessons.now().getTime() - 15 * 60000);
      const rows = await repo.find({ where: [{ state: 'deleting' }, { state: 'ready', expiresAt: LessThanOrEqual(this.lessons.now()) },
        { state: 'uploading', createdAt: LessThanOrEqual(stale) }, { pendingAt: LessThanOrEqual(stale) }], order: { createdAt: 'ASC' }, take: 20 });
      let removed = 0;
      for (const snapshot of rows) {
        const student = this.lessons.data.createQueryRunner();
        let studentLocked = false;
        try {
          await student.connect();
          const acquired = await student.query('SELECT GET_LOCK(?, 0) AS acquired', [this.lockName(snapshot.studentId)]);
          if (Number(acquired[0]?.acquired) !== 1) continue;
          studentLocked = true;
          const current = await student.manager.getRepository(ReaderUstadSubmission).findOne({ where: { id: snapshot.id } });
          if (!current) continue;
          if (current.pendingStorageKey) {
            await this.storage.remove(current.pendingStorageKey);
            await repo.update({ id: current.id }, { pendingStorageKey: null, pendingAt: null });
          }
          if (current.state === 'deleting' || current.state === 'ready' && current.expiresAt.getTime() <= this.lessons.now().getTime() ||
              current.state === 'uploading' && current.createdAt.getTime() <= stale.getTime()) {
            await repo.update({ id: current.id }, { state: 'deleting' });
            await this.storage.remove(current.storageKey);
            await repo.update({ id: current.id }, { state: 'deleted' });
            removed++;
          }
        } catch {
          // Keep deletion tombstones and byte reservations until removal succeeds.
        } finally {
          if (studentLocked) await this.releaseRunner(student, snapshot.studentId);
          else await student.release();
        }
      }
      return removed;
    } finally {
      try { if (locked) await this.releaseNamedLock(runner, 'quran-ustad-cleanup-v1'); }
      finally { await runner.release(); this.cleaning = false; }
    }
  }
}
