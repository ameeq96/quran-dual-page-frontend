import './env.js';
import { startReaderSync } from './study/quran_content_sync.service.js';
import { createVoiceTranscriptionRouter } from './voice/voice_transcription.service.js';
import 'reflect-metadata';
import express, {
  type ErrorRequestHandler,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import { createReadingSessionsRouter } from './reading_sessions/reading_sessions.service.js';
import multer from 'multer';
import { diskStorage } from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { QueryFailedError } from 'typeorm';
import { AdminService } from './admin/admin.service.js';
import { AnnouncementsService } from './announcements/announcements.service.js';
import { AssetPacksService } from './asset_packs/asset_packs.service.js';
import { AuthService } from './auth/auth.service.js';
import { ContentDatasetsService } from './content_datasets/content_datasets.service.js';
import { AppDataSource } from './db.js';
import {
  AdminUser,
  Announcement,
  AppSetting,
  AppUser,
  ContentDataset,
  Edition,
  FeatureFlag,
  PageReport,
} from './entities/index.js';
import { HttpError, isHttpError } from './errors.js';
import { EditionsService } from './editions/editions.service.js';
import { ensureStorageDirectory, ensureStorageRoot, storageRoot } from './common/storage-paths.js';
import { MemoryCacheService } from './common/cache/memory-cache.service.js';
import { PublicAiService } from './public/public_ai.service.js';
import { PublicSearchService } from './public/public_search.service.js';
import { seedDefaults } from './seed/seed-admin.js';
import { SettingsService } from './settings/settings.service.js';
import { UsersService } from './users/users.service.js';
import { ReaderPushService } from './users/reader-push.service.js';
import { createPageReportSubmissionGuard, PageReportsService } from './page_reports/page_reports.service.js';
import { createUstadRequestGuard, ReaderUstadService, ustadBody, type UstadActor } from './ustad/reader_ustad.service.js';
import { ReaderUstadAudioService, type UstadUploadLease } from './ustad/reader_ustad_audio.service.js';

type AsyncRoute = (req: Request, res: Response) => Promise<unknown> | unknown;
type StartupState = {
  status: 'starting' | 'ok' | 'error';
  error?: string;
  updatedAt: string;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, '../dist');
const host = process.env.HOST || '0.0.0.0';
const port = Number(process.env.PORT || 3000);

function route(handler: AsyncRoute): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(handler(req, res))
      .then((result) => {
        if (!res.headersSent) {
          res.json(result);
        }
      })
      .catch(next);
  };
}

function getBearerToken(req: Request) {
  const header = req.get('authorization') ?? '';
  const [scheme, token] = header.split(' ');
  return scheme?.toLowerCase() === 'bearer' && token ? token : null;
}

async function verifyLoginCaptcha(captchaToken: unknown) {
  const siteKey = process.env.VITE_RECAPTCHA_SITE_KEY?.trim();
  const secretKey = process.env.RECAPTCHA_SECRET_KEY?.trim();
  if (!siteKey && !secretKey) {
    return;
  }
  if (!siteKey || !secretKey) {
    throw new HttpError(503, 'Sign-in verification is not configured.');
  }
  if (typeof captchaToken !== 'string' || !captchaToken.trim()) {
    throw new HttpError(403, 'Complete reCAPTCHA before signing in.');
  }

  let expectedHostname: string;
  try {
    expectedHostname = new URL(process.env.APP_URL || 'https://quranadmin.opplexify.com').hostname;
  } catch {
    throw new HttpError(503, 'Sign-in verification is not configured.');
  }

  let result: Record<string, unknown>;
  try {
    const response = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: secretKey, response: captchaToken.trim() }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      throw new Error('reCAPTCHA service unavailable');
    }
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid reCAPTCHA response');
    }
    result = payload as Record<string, unknown>;
  } catch {
    throw new HttpError(503, 'Unable to verify reCAPTCHA. Please try again.');
  }

  const age = Date.now() - Date.parse(typeof result.challenge_ts === 'string' ? result.challenge_ts : '');
  if (
    result.success !== true ||
    result.action !== 'login' ||
    (result.hostname !== expectedHostname && result.hostname !== 'quran.opplexify.com') ||
    typeof result.score !== 'number' ||
    !Number.isFinite(result.score) ||
    result.score < 0.5 ||
    result.score > 1 ||
    !Number.isFinite(age) ||
    age < -30000 ||
    age > 120000
  ) {
    throw new HttpError(403, 'reCAPTCHA verification failed. Please try again.');
  }
}

function isDatabaseMissingConfiguration(error: unknown) {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.message.includes('Access denied') ||
    error.message.includes('ECONNREFUSED') ||
    error.message.includes('Unknown database') ||
    error.message.includes('getaddrinfo')
  );
}

function describeError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function unavailableHandler(startupState: StartupState, serviceName: string): RequestHandler {
  return (_req, res) => {
    res.status(503).json({
      message: `${serviceName} is not available yet`,
      status: startupState.status,
      error: startupState.error,
      timestamp: new Date().toISOString(),
    });
  };
}

function publishedAnnouncements<T extends { publishAt: Date | null }>(items: T[], now = Date.now()) {
  return items.filter((item) => !item.publishAt || item.publishAt.getTime() <= now);
}

function registerReactFallback(app: express.Express) {
  app.use(express.static(distPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

async function bootstrap() {
  const startupState: StartupState = {
    status: 'starting',
    updatedAt: new Date().toISOString(),
  };

  const app = express();
  app.set('trust proxy', true);

  app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type,Authorization,Range,If-Range,X-Reader-Device-Id');
    if (req.path.startsWith('/assets/')) {
      res.header('Access-Control-Expose-Headers', 'Content-Length,Content-Range,Accept-Ranges,ETag,Last-Modified');
    }
    if (req.method === 'OPTIONS') {
      res.sendStatus(204);
      return;
    }
    next();
  });

  app.use('/public/reading-sessions', express.json({ limit: '4kb', strict: true }), createReadingSessionsRouter());
  app.use('/public/page-reports', createPageReportSubmissionGuard(), express.json({ limit: '8kb', strict: true }));
  app.use('/public/ustad', createUstadRequestGuard(), express.json({ limit: '8kb', strict: true }));
  app.use('/public/ai/voice-transcribe', createVoiceTranscriptionRouter());
  app.use('/public/ai/voice-intent', express.json({ limit: '48kb', strict: true }));
  app.use(express.json({ limit: '25mb' }));
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  app.get('/health', (_req, res) => {
    res.status(startupState.status === 'error' ? 503 : 200).json({
      status: startupState.status === 'ok' ? 'ok' : startupState.status,
      app: process.env.APP_NAME || 'quran-admin-backend',
      env: process.env.NODE_ENV || 'development',
      database: AppDataSource.isInitialized ? 'connected' : 'not-connected',
      storageRoot,
      error: startupState.error,
      updatedAt: startupState.updatedAt,
      timestamp: new Date().toISOString(),
    });
  });

  app.listen(port, host, () => {
    console.log(`Quran admin app listening on ${host}:${port}`);
    console.log(`Serving React app from ${distPath}`);
    console.log(`Configured persistent assets root: ${storageRoot}`);
  });

  let assetsRegistered = false;

  try {
    ensureStorageRoot();

    app.use(
      '/assets',
      express.static(storageRoot, {
        cacheControl: true,
        etag: true,
        fallthrough: false,
        immutable: true,
        index: false,
        lastModified: true,
        maxAge: '365d',
      }),
    );
    assetsRegistered = true;

    await AppDataSource.initialize();
    await seedDefaults(AppDataSource);

    const cache = new MemoryCacheService();
    const assetPacksService = new AssetPacksService(cache);
    const authService = new AuthService(AppDataSource.getRepository(AdminUser));
    const adminService = new AdminService(
      AppDataSource.getRepository(AppUser),
      AppDataSource.getRepository(Edition),
      AppDataSource.getRepository(ContentDataset),
      AppDataSource.getRepository(Announcement),
      AppDataSource.getRepository(AppSetting),
      AppDataSource.getRepository(FeatureFlag),
      assetPacksService,
      cache,
    );
    const usersService = new UsersService(AppDataSource.getRepository(AppUser), cache);
    const readerPushService = new ReaderPushService(
      AppDataSource.getRepository(AppSetting), AppDataSource.getRepository(AppUser),
    );
    const editionsService = new EditionsService(AppDataSource.getRepository(Edition), cache);
    const pageReportsService = new PageReportsService(
      AppDataSource.getRepository(PageReport), AppDataSource.getRepository(Edition),
    );
    const ustadService = new ReaderUstadService(AppDataSource);
    const ustadAudioService = new ReaderUstadAudioService(ustadService);
    const announcementsService = new AnnouncementsService(
      AppDataSource.getRepository(Announcement),
      cache,
    );
    const settingsService = new SettingsService(
      AppDataSource.getRepository(AppSetting),
      AppDataSource.getRepository(FeatureFlag),
      cache,
    );
    const contentDatasetsService = new ContentDatasetsService(
      AppDataSource.getRepository(ContentDataset),
      cache,
    );
    const publicAiService = new PublicAiService(AppDataSource.getRepository(AppSetting), cache);
    const publicSearchService = new PublicSearchService(
      AppDataSource.getRepository(ContentDataset),
      cache,
    );

  const apiRouter = express.Router();
  const publicRouter = express.Router();
  const readerSync = startReaderSync();
  publicRouter.post('/reader/content-sync', route(async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    const kind = req.body?.kind;
    if (req.body?.readerSchema !== 1 || kind !== 'audio') return res.sendStatus(400);
    if (!readerSync) return res.sendStatus(503);
    const state = await readerSync.audio.current();
    if (!state) return res.sendStatus(503);
    if (req.body.version === state.version) return res.status(204).end();
    return res.json({ readerSchema: 1, kind, version: state.version, data: state.data });
  }));
  const ustadRouter = express.Router();
  ustadRouter.use((req, res, next) => {
    usersService.readerAccounts.authorizeFeature(req.get('X-Reader-Device-Id'), getBearerToken(req) ?? undefined)
      .then(async (actor) => {
        ustadService.admitActor(actor);
        res.locals.ustadActor = actor;
        await ustadAudioService.cleanup().catch(() => {});
        next();
      }).catch(next);
  });
  const lessonActor = (res: Response) => res.locals.ustadActor as UstadActor;
  ustadRouter.get('/links', route((req, res) => ustadService.links(lessonActor(res), req.query.page, req.query.pageSize)));
  ustadRouter.post('/invites', route((req, res) => ustadService.createInvite(lessonActor(res), req.body)));
  ustadRouter.post('/invites/preview', route((req, res) => ustadService.previewInvite(lessonActor(res), req.body)));
  ustadRouter.post('/invites/accept', route((req, res) => ustadService.acceptInvite(lessonActor(res), req.body)));
  ustadRouter.post('/links/:id/revoke', route(async (req, res) => {
    ustadBody(req.body, []);
    const result = await ustadService.revoke(lessonActor(res), req.params.id);
    ustadAudioService.cancelPendingLink(req.params.id);
    await ustadAudioService.cleanup(true).catch(() => {});
    return result;
  }));
  ustadRouter.get('/assignments', route((req, res) => ustadService.assignments(lessonActor(res), req.query.linkId, req.query.page, req.query.pageSize)));
  ustadRouter.get('/submissions', route((req, res) => ustadService.submissions(lessonActor(res), req.query.assignmentId, req.query.page, req.query.pageSize)));
  ustadRouter.post('/links/:id/assignments', route((req, res) => ustadService.createAssignment(lessonActor(res), req.params.id, req.body)));
  ustadRouter.post('/assignments/:id/cancel', route(async (req, res) => {
    ustadBody(req.body, []);
    const result = await ustadService.cancelAssignment(lessonActor(res), req.params.id);
    await ustadAudioService.cleanup(true).catch(() => {});
    return result;
  }));
  ustadRouter.post('/assignments/:id/submissions', route(async (req, res) => {
    let lease: UstadUploadLease | undefined;
    let rejectUpload: ((error: Error) => void) | undefined;
    let aborted = false;
    const abort = () => { aborted = true; rejectUpload?.(new HttpError(408, 'The recording upload was interrupted.')); };
    const close = () => { if (!req.complete) abort(); };
    const deadline = setTimeout(() => { abort(); req.destroy(); }, 120000);
    req.once('aborted', abort);
    req.once('close', close);
    try {
      await new Promise<void>((resolve, reject) => {
        rejectUpload = reject;
        const recorderUpload = multer({
          storage: diskStorage({
            destination: (_request, _file, done) => done(null, path.dirname(lease!.tempPath)),
            filename: (_request, _file, done) => done(null, path.basename(lease!.tempPath)),
          }),
          limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 2, parts: 3, fieldSize: 100, fieldNameSize: 40 },
          fileFilter: (request, file, done) => {
            ustadAudioService.reserve(lessonActor(res), req.params.id, request.body, file.mimetype)
              .then(async (reserved) => {
                lease = reserved;
                lease.abort = () => { abort(); req.destroy(); };
                if (aborted) { await ustadAudioService.release(lease); done(new HttpError(408, 'The recording upload was interrupted.')); }
                else done(null, true);
              }).catch((error: unknown) => done(error instanceof Error ? error : new Error('Recording upload failed.')));
          },
        }).single('file');
        recorderUpload(req, res, (error: unknown) => {
          rejectUpload = undefined;
          if (error instanceof multer.MulterError) reject(new HttpError(error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, 'The recording upload exceeds its allowed fields or size.'));
          else if (error) reject(error);
          else resolve();
        });
      });
      ustadBody(req.body, ['clientUploadId', 'durationMillis']);
      if (!req.file || !lease || req.file.path !== lease.tempPath || aborted) throw new HttpError(400, 'Attach one recording after its upload details.');
      return await ustadAudioService.finish(lease, () => usersService.readerAccounts.authorizeFeature(req.get('X-Reader-Device-Id'), getBearerToken(req) ?? undefined));
    } finally {
      clearTimeout(deadline);
      req.removeListener('aborted', abort);
      req.removeListener('close', close);
      if (lease) await ustadAudioService.release(lease);
    }
  }));
  ustadRouter.get('/submissions/:id/audio', route(async (req, res) => {
    const audio = await ustadAudioService.audio(lessonActor(res), req.params.id);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Type', audio.mimeType);
    res.setHeader('Content-Length', String(audio.bytes));
    res.setHeader('Content-Disposition', 'inline; filename="private-lesson-audio"');
    await new Promise<void>((resolve, reject) => res.sendFile(audio.path, { cacheControl: false, acceptRanges: false }, (error) => error ? reject(error) : resolve()));
  }));
  ustadRouter.patch('/submissions/:id/feedback', route((req, res) => ustadService.feedback(lessonActor(res), req.params.id, req.body)));
  ustadRouter.delete('/submissions/:id', route(async (req, res) => {
    ustadBody(req.body ?? {}, []);
    const result = await ustadService.deleteSubmission(lessonActor(res), req.params.id);
    await ustadAudioService.cleanup(true).catch(() => {});
    return result;
  }));
  ustadRouter.delete('/links/:id/data', route(async (req, res) => {
    ustadBody(req.body ?? {}, []);
    const result = await ustadService.deleteLinkData(lessonActor(res), req.params.id);
    ustadAudioService.cancelPendingLink(req.params.id);
    await ustadAudioService.cleanup(true).catch(() => {});
    return result;
  }));
  publicRouter.use('/ustad', ustadRouter);
  const upload = multer({
    storage: diskStorage({
      destination: ensureStorageDirectory('tmp'),
      filename: (_req, file, cb) => {
        const timestamp = Date.now();
        const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, `${timestamp}-${safe}`);
      },
    }),
  });

  apiRouter.post(
    '/auth/login',
    route(async (req) => {
      const body = req.body as { email?: string; password?: string; captchaToken?: unknown };
      await verifyLoginCaptcha(body.captchaToken);
      return authService.login(body.email ?? '', body.password ?? '');
    }),
  );

  apiRouter.use((req, _res, next) => {
    const token = getBearerToken(req);
    if (!token) {
      next(new HttpError(401, 'Unauthorized'));
      return;
    }

    try {
      authService.verifyToken(token);
      next();
    } catch {
      next(new HttpError(401, 'Unauthorized'));
    }
  });

  apiRouter.get('/admin/overview', route(() => adminService.getOverview()));
  apiRouter.get('/admin/content', route(() => adminService.getContentStatus()));
  apiRouter.get('/page-reports', route((req) => pageReportsService.findAll(
    req.query.page === undefined ? undefined : String(req.query.page),
    req.query.pageSize === undefined ? undefined : String(req.query.pageSize),
    req.query.status,
  )));
  apiRouter.patch('/page-reports/:id', route((req) => pageReportsService.review(req.params.id, req.body)));

  apiRouter.get(
    '/users',
    route((req) => usersService.findAll(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.get('/users/:id/sync', route((req) => usersService.findSyncState(Number(req.params.id))));
  apiRouter.patch(
    '/users/:id/active',
    route((req) =>
      usersService.toggleActive(Number(req.params.id), Boolean((req.body as { active?: boolean }).active)),
    ),
  );

  apiRouter.get(
    '/editions',
    route((req) => editionsService.findAll(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.post('/editions', route((req) => editionsService.upsert(req.body as Partial<Edition>)));
  apiRouter.patch(
    '/editions/:id/enabled',
    route((req) =>
      editionsService.toggle(Number(req.params.id), Boolean((req.body as { enabled?: boolean }).enabled)),
    ),
  );

  apiRouter.get(
    '/announcements',
    route((req) => announcementsService.findAll(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.post(
    '/announcements',
    route((req) => {
      const body = req.body as {
        id?: number;
        title?: string;
        body?: string;
        active?: boolean;
        publishAt?: string;
      };
      return announcementsService.upsert({
        ...body,
        publishAt: body.publishAt ? new Date(body.publishAt) : null,
      });
    }),
  );
  apiRouter.patch(
    '/announcements/:id/active',
    route((req) =>
      announcementsService.toggle(Number(req.params.id), Boolean((req.body as { active?: boolean }).active)),
    ),
  );

  apiRouter.get(
    '/settings',
    route((req) => settingsService.getSettings(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.post('/settings', route((req) => settingsService.upsertSetting(req.body as Partial<AppSetting>)));
  apiRouter.get('/settings/by-key/:key', route((req) => settingsService.getSettingByKey(req.params.key)));
  apiRouter.get(
    '/settings/flags',
    route((req) => settingsService.getFlags(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.patch(
    '/settings/flags/:id',
    route((req) =>
      settingsService.toggleFlag(Number(req.params.id), Boolean((req.body as { enabled?: boolean }).enabled)),
    ),
  );

  apiRouter.get('/analytics/summary', route(() => usersService.getActivitySummary()));

  apiRouter.get(
    '/content-datasets',
    route((req) => contentDatasetsService.list(req.query.page as string, req.query.pageSize as string)),
  );
  apiRouter.get('/content-datasets/active', route(() => contentDatasetsService.activeDatasets()));
  apiRouter.post(
    '/content-datasets/:key/upload',
    upload.single('file'),
    route((req) => {
      const body = req.body as { version?: string };
      if (!req.file) {
        return { error: 'file missing' };
      }
      if (!body.version) {
        return { error: 'version missing' };
      }
      return contentDatasetsService.uploadDataset(req.params.key, body.version, req.file.path);
    }),
  );
  apiRouter.post(
    '/content-datasets/:key/activate',
    route((req) =>
      contentDatasetsService.activateDataset(
        req.params.key,
        String((req.body as { version?: string }).version ?? ''),
      ),
    ),
  );

  publicRouter.post('/page-reports', route((req) => pageReportsService.submit(req.body)));
  publicRouter.get(
    '/config',
    route(async (req) => {
      const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol;
      const hostHeader = req.get('host');
      const cacheKey = `public-config:${proto}:${hostHeader ?? 'unknown-host'}`;

      const config = await cache.getOrSet(cacheKey, 60_000, async () => {
        const publicBaseUrl = hostHeader ? `${proto}://${hostHeader}` : '';
        const assetsBaseUrl = publicBaseUrl ? `${publicBaseUrl}/assets` : '';
        const [
          activeAssetPacks,
          zipAssetPacks,
          activeDatasets,
          editions,
          settings,
          flags,
          announcements,
        ] = await Promise.all([
          assetPacksService.activePacks(),
          assetPacksService.zipCatalog(),
          contentDatasetsService.activeDatasets(),
          AppDataSource.getRepository(Edition).find({
            order: { id: 'ASC' },
            select: { key: true, label: true, enabled: true },
          }),
          AppDataSource.getRepository(AppSetting).find({
            select: { key: true, value: true },
          }),
          AppDataSource.getRepository(FeatureFlag).find({
            select: { key: true, enabled: true },
          }),
          AppDataSource.getRepository(Announcement).find({
            where: { active: true },
            select: { id: true, title: true, body: true, publishAt: true },
          }),
        ]);

        return {
          assetsBaseUrl,
          assetPacks: activeAssetPacks.map((pack) => ({
            edition: pack.edition,
            folderName: pack.folderName,
            version: pack.version,
            pageCount: pack.pageCount,
            fileExtension: pack.fileExtension,
            availableImportedPages: pack.availableImportedPages,
            contiguousImportedPageStart: pack.contiguousImportedPageStart,
            contiguousImportedPageEnd: pack.contiguousImportedPageEnd,
          })),
          zipAssetPacks: zipAssetPacks.map((pack) => ({
            key: pack.key,
            edition: pack.edition,
            fileName: pack.fileName,
            sizeBytes: pack.sizeBytes,
            modifiedAt: pack.modifiedAt,
            url: publicBaseUrl ? `${publicBaseUrl}${pack.publicPath}` : pack.publicPath,
          })),
          contentDatasets: activeDatasets.map((dataset) => ({
            key: dataset.key,
            version: dataset.version,
            url: publicBaseUrl ? `${publicBaseUrl}${dataset.publicPath}` : dataset.publicPath,
          })),
          editions: editions.map((edition) => ({
            key: edition.key,
            label: edition.label,
            enabled: edition.enabled,
          })),
          settings: settings
            .filter((setting) => isPublicSetting(setting.key))
            .map((setting) => ({ key: setting.key, value: setting.value })),
          featureFlags: flags.map((flag) => ({
            key: flag.key,
            enabled: flag.enabled,
          })),
          announcements: announcements.map((item) => ({
            id: item.id,
            title: item.title,
            body: item.body,
            publishAt: item.publishAt,
          })),
          serverTime: new Date().toISOString(),
        };
      });
      return {
        ...config,
        announcements: publishedAnnouncements(config.announcements),
      };
    }),
  );

  publicRouter.get(
    '/asset-packs.json',
    route(async (req) => {
      const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol;
      const hostHeader = req.get('host');
      const publicBaseUrl = hostHeader ? `${proto}://${hostHeader}` : '';
      const packs = await assetPacksService.zipCatalog();

      return {
        assetPacks: packs.map((pack) => ({
          key: pack.key,
          edition: pack.edition,
          fileName: pack.fileName,
          sizeBytes: pack.sizeBytes,
          modifiedAt: pack.modifiedAt,
          url: publicBaseUrl ? `${publicBaseUrl}${pack.publicPath}` : pack.publicPath,
        })),
      };
    }),
  );

  publicRouter.post('/ai/run', route((req) => publicAiService.runTool(req.body)));
  publicRouter.post('/ai/voice-intent', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  }, route((req) => publicAiService.runVoiceIntent(req.body, req.ip ?? 'unknown')));
  publicRouter.get('/search/surahs', route((req) => publicSearchService.searchSurahs(String(req.query.q ?? ''))));
  publicRouter.get('/search/juzs', route((req) => publicSearchService.searchJuzs(String(req.query.q ?? ''))));
  publicRouter.get(
    '/search/markers',
    route((req) =>
      publicSearchService.searchMarkers(
        String(req.query.category ?? 'ruku'),
        String(req.query.q ?? ''),
      ),
    ),
  );
  publicRouter.get(
    '/search/ayahs',
    route((req) =>
      publicSearchService.searchAyahs(
        String(req.query.q ?? ''),
        req.query.limit ? Number(req.query.limit) : undefined,
      ),
    ),
  );
  publicRouter.get(
    '/search/text',
    route((req) =>
      publicSearchService.searchText(
        String(req.query.q ?? ''),
        req.query.limit ? Number(req.query.limit) : undefined,
      ),
    ),
  );
  publicRouter.post('/sync/push', route((req) => usersService.pushSync(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.get('/sync/pull', route((req) => usersService.pullSync(String(req.query.deviceId ?? ''), getBearerToken(req) ?? undefined)));
  const readerRequestWindows = new Map<string, { until: number; count: number }>();
  publicRouter.use(['/sync/account', '/sync/pairing', '/reminders'], (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const now = Date.now();
    for (const [key, item] of readerRequestWindows) if (item.until <= now) readerRequestWindows.delete(key);
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const item = readerRequestWindows.get(key) ?? { until: now + 60_000, count: 0 };
    if ((!readerRequestWindows.has(key) && readerRequestWindows.size >= 4096) || ++item.count > 30) {
      next(new HttpError(429, 'Too many reader requests. Try again later.')); return;
    }
    readerRequestWindows.set(key, item);
    if (req.method !== 'GET' && (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
        Buffer.byteLength(JSON.stringify(req.body), 'utf8') > 16_384)) {
      next(new HttpError(400, 'A valid reader request is required.')); return;
    }
    next();
  });
  publicRouter.post('/sync/account/status', route((req) => usersService.readerAccounts.status(req.body.deviceId, getBearerToken(req) ?? undefined)));
  publicRouter.post('/sync/account/register', route((req) => usersService.readerAccounts.register(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.post('/sync/account/login', route((req) => usersService.readerAccounts.login(req.body)));
  publicRouter.post('/sync/account/recover', route((req) => usersService.readerAccounts.recover(req.body)));
  publicRouter.post('/sync/pairing/create', route((req) => usersService.readerAccounts.createPairing(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.post('/sync/pairing/redeem', route((req) => usersService.readerAccounts.redeemPairing(req.body)));
  publicRouter.post('/sync/pairing/cancel', route((req) => usersService.readerAccounts.cancelPairing(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.get('/reminders/config', route(() => readerPushService.configuration()));
  publicRouter.post('/reminders/subscribe', route((req) => readerPushService.save(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.post('/reminders/unsubscribe', route((req) => readerPushService.remove(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.get('/reminders/prayer/config', route(() => readerPushService.prayerConfiguration()));
  publicRouter.post('/reminders/prayer/subscribe', route((req) => readerPushService.savePrayer(req.body, getBearerToken(req) ?? undefined)));
  publicRouter.post('/reminders/prayer/unsubscribe', route((req) => readerPushService.removePrayer(req.body, getBearerToken(req) ?? undefined)));

  app.use('/api', apiRouter);
  app.use('/public', publicRouter);
  registerReactFallback(app);
  app.use(errorHandler);

  startupState.status = 'ok';
  startupState.error = undefined;
  startupState.updatedAt = new Date().toISOString();
  readerPushService.start();
  ustadAudioService.start();
  console.log(`Serving persistent assets from ${storageRoot}`);
  } catch (error: unknown) {
    startupState.status = 'error';
    startupState.error = describeError(error);
    startupState.updatedAt = new Date().toISOString();

    if (isDatabaseMissingConfiguration(error)) {
      console.error('Database startup failed. Check DB_HOST, DB_USER, DB_PASS, and DB_NAME.');
    }

    console.error(error);

    if (!assetsRegistered) {
      app.use('/assets', unavailableHandler(startupState, 'Persistent assets'));
    }

    app.use('/api', unavailableHandler(startupState, 'Admin API'));
    app.use('/public', unavailableHandler(startupState, 'Public API'));
    registerReactFallback(app);
    app.use(errorHandler);
  }
}

function isPublicSetting(key: string) {
  const normalized = key.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return !(
    normalized === 'ai_secret' ||
    normalized === 'ai_custom_headers_json' ||
    normalized === 'ai_system_prompt' ||
    normalized.includes('password') ||
    normalized.includes('secret') ||
    normalized.includes('token') ||
    normalized.endsWith('_key')
  );
}

const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
  if (isHttpError(error)) {
    res.status(error.statusCode).json({ message: error.message });
    return;
  }

  const staticStatus =
    typeof (error as { status?: unknown }).status === 'number'
      ? (error as { status: number }).status
      : null;
  if (staticStatus && staticStatus >= 400 && staticStatus < 500) {
    res.status(staticStatus).json({ message: error.message || 'Request failed' });
    return;
  }

  if (error instanceof QueryFailedError) {
    res.status(500).json({ message: 'Database request failed' });
    return;
  }

  console.error(error);
  res.status(500).json({ message: 'Internal server error' });
};

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
});

bootstrap().catch((error: unknown) => {
  if (isDatabaseMissingConfiguration(error)) {
    console.error('Database startup failed. Check DB_HOST, DB_USER, DB_PASS, and DB_NAME.');
  }
  console.error(error);
  process.exit(1);
});
