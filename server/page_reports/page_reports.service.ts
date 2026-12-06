import { isIP } from 'node:net';
import { Repository } from 'typeorm';
import type { RequestHandler } from 'express';
import { buildPaginatedResponse, normalizePagination } from '../common/pagination/pagination.js';
import { Edition } from '../entities/edition.entity.js';
import { PageReport, type PageReportIssueType, type PageReportStatus } from '../entities/page_report.entity.js';
import { HttpError } from '../errors.js';

export type { PageReportIssueType, PageReportStatus } from '../entities/page_report.entity.js';

export type PageReportReceipt = {
  success: true;
  clientReportId: string;
  reportId: number;
};

const ISSUE_TYPES = new Set<PageReportIssueType>(['missing', 'blurred', 'wrong_page', 'other']);
const STATUSES = new Set<PageReportStatus>(['open', 'in_review', 'resolved', 'rejected']);
const SUBMISSION_FIELDS = new Set(['clientReportId', 'editionKey', 'pageNumber', 'issueType', 'description']);
const REVIEW_FIELDS = new Set(['status', 'reviewNote']);
type Submission = Pick<PageReport, 'clientReportId' | 'editionKey' | 'pageNumber' | 'issueType' | 'description'>;

export function createPageReportSubmissionGuard(): RequestHandler {
  const windows = new Map<string, { until: number; count: number }>();
  let globalWindow = { until: 0, count: 0 };
  return (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') { next(); return; }
    const now = Date.now();
    if (globalWindow.until <= now) globalWindow = { until: now + 60_000, count: 0 };
    for (const [key, item] of windows) if (item.until <= now) windows.delete(key);
    const peer = req.socket.remoteAddress || 'unknown';
    const loopbackProxy = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    const forwarded = loopbackProxy ? req.headers['x-forwarded-for'] : undefined;
    const candidate = typeof forwarded === 'string' ? forwarded.slice(forwarded.lastIndexOf(',') + 1).trim() : '';
    const key = isIP(candidate) ? candidate : peer;
    const item = windows.get(key) ?? { until: now + 60_000, count: 0 };
    if (globalWindow.count >= 120 || item.count >= 6 || (!windows.has(key) && windows.size >= 4096)) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((globalWindow.until - now) / 1000))));
      next(new HttpError(429, 'Too many page reports. Your local report can be retried later.'));
      return;
    }
    globalWindow.count++;
    item.count++;
    windows.set(key, item);
    if (!req.is('application/json')) {
      next(new HttpError(415, 'Page reports must be sent as JSON.'));
      return;
    }
    next();
  };
}

function bodyObject(payload: unknown, fields: Set<string>): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.keys(payload).some((key) => !fields.has(key))) {
    throw new HttpError(400, 'A valid page report request is required.');
  }
  return payload as Record<string, unknown>;
}

function reportText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length > 1000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
    throw new HttpError(400, `${label} must contain at most 1000 characters.`);
  }
  return value.trim();
}

function normalizeEdition(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64) return null;
  const key = value.trim().toLowerCase();
  const lines = /^(\d+)_lines?$/.exec(key);
  const normalized = lines ? `${lines[1]}_lines` : key === 'kanzuliman' ? 'kanzul_iman' : key;
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(normalized) ? normalized : null;
}

function databaseCode(error: unknown): unknown {
  if (!error || typeof error !== 'object') return undefined;
  const item = error as { code?: unknown; driverError?: { code?: unknown } };
  return item.driverError?.code ?? item.code;
}

export class PageReportsService {
  private readonly now: () => Date;

  constructor(
    private readonly repo: Repository<PageReport>,
    private readonly editions: Repository<Edition>,
    options: { now?: () => Date } = {},
  ) {
    this.now = options.now ?? (() => new Date());
  }

  async submit(payload: unknown): Promise<PageReportReceipt> {
    const body = bodyObject(payload, SUBMISSION_FIELDS);
    const editionKey = normalizeEdition(body.editionKey);
    if (typeof body.clientReportId !== 'string' || !/^[a-f0-9]{32}$/.test(body.clientReportId) ||
        !editionKey || typeof body.pageNumber !== 'number' || !Number.isInteger(body.pageNumber) ||
        body.pageNumber < 1 || body.pageNumber > 10000 ||
        typeof body.issueType !== 'string' || !ISSUE_TYPES.has(body.issueType as PageReportIssueType)) {
      throw new HttpError(400, 'Choose a valid edition, page and issue type.');
    }
    const submission: Submission = {
      clientReportId: body.clientReportId,
      editionKey,
      pageNumber: body.pageNumber,
      issueType: body.issueType as PageReportIssueType,
      description: reportText(body.description, 'Description'),
    };
    return this.reportingOperation(async () => {
      const previous = await this.repo.findOne({ where: { clientReportId: submission.clientReportId } });
      if (previous) return this.receipt(previous, submission);
      const editions = await this.editions.find({ select: { key: true } });
      if (!editions.some((edition) => normalizeEdition(edition.key) === editionKey)) {
        throw new HttpError(400, 'Choose a known Quran edition.');
      }
      try {
        const saved = await this.repo.save(this.repo.create({
          ...submission, status: 'open', reviewNote: '', createdAt: this.now(), reviewedAt: null,
        }));
        return this.receipt(saved, submission);
      } catch (error) {
        if (databaseCode(error) === 'ER_DUP_ENTRY') {
          const duplicate = await this.repo.findOne({ where: { clientReportId: submission.clientReportId } });
          if (duplicate) return this.receipt(duplicate, submission);
        }
        throw error;
      }
    });
  }

  async findAll(rawPage?: number | string, rawPageSize?: number | string, rawStatus?: unknown) {
    const status = rawStatus === undefined || rawStatus === '' ? undefined : rawStatus;
    if (status !== undefined && (typeof status !== 'string' || !STATUSES.has(status as PageReportStatus))) {
      throw new HttpError(400, 'Choose a valid page report status.');
    }
    if (rawPage !== undefined && (!Number.isInteger(Number(rawPage)) || Number(rawPage) < 1 || Number(rawPage) > 1000000) ||
        rawPageSize !== undefined && (!Number.isInteger(Number(rawPageSize)) || Number(rawPageSize) < 1)) {
      throw new HttpError(400, 'Choose valid page report pagination.');
    }
    const { page, pageSize, skip, take } = normalizePagination(rawPage, rawPageSize);
    return this.reportingOperation(async () => {
      const [items, totalItems] = await this.repo.findAndCount({
        where: status === undefined ? undefined : { status: status as PageReportStatus },
        order: { createdAt: 'DESC', id: 'DESC' }, skip, take,
      });
      return buildPaginatedResponse(items, totalItems, page, pageSize);
    });
  }

  async review(rawId: unknown, payload: unknown): Promise<PageReport> {
    const id = typeof rawId === 'number' ? rawId : typeof rawId === 'string' && /^[1-9]\d{0,9}$/.test(rawId) ? Number(rawId) : NaN;
    if (!Number.isSafeInteger(id) || id < 1 || id > 4294967295) throw new HttpError(400, 'Choose a valid page report.');
    const body = bodyObject(payload, REVIEW_FIELDS);
    if (typeof body.status !== 'string' || !STATUSES.has(body.status as PageReportStatus)) {
      throw new HttpError(400, 'Choose a valid page report status.');
    }
    const status = body.status as PageReportStatus;
    const reviewNote = body.reviewNote === undefined ? undefined : reportText(body.reviewNote, 'Review note');
    return this.reportingOperation(async () => {
      const previous = await this.repo.findOne({ where: { id } });
      if (!previous) throw new HttpError(404, 'Page report not found.');
      await this.repo.update({ id }, {
        status, ...(reviewNote === undefined ? {} : { reviewNote }),
        reviewedAt: status === 'open' ? null : this.now(),
      });
      const saved = await this.repo.findOne({ where: { id } });
      if (!saved) throw new HttpError(404, 'Page report not found.');
      return saved;
    });
  }

  private receipt(record: PageReport, submission: Submission): PageReportReceipt {
    if (record.editionKey !== submission.editionKey || record.pageNumber !== submission.pageNumber ||
        record.issueType !== submission.issueType || record.description !== submission.description) {
      throw new HttpError(409, 'This page report identifier was already used for a different report.');
    }
    return { success: true, clientReportId: record.clientReportId, reportId: record.id };
  }

  private async reportingOperation<T>(run: () => Promise<T>): Promise<T> {
    try { return await run(); }
    catch (error) {
      if (databaseCode(error) === 'ER_NO_SUCH_TABLE') {
        throw new HttpError(503, 'Page reporting is not available on this server yet. Your local report can be retried later.');
      }
      throw error;
    }
  }
}
