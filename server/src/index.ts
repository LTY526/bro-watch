import type { Database } from 'bun:sqlite';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import {
  AuthRateLimiter,
  cleanupExpiredSessions,
  createCsrfGuard,
  createSessionSlideMiddleware,
  seedAdminFromConfigSync,
} from './auth';
import { loadConfig, type AppConfig } from './config';
import { checkDatabaseHealth, openDatabase } from './db';
import { DomainEventBus } from './events/bus';
import { OutboxWorker } from './events/outbox';
import { registerJellyfinListener } from './listeners/jellyfin';
import { SseBroker } from './listeners/sse';
import { createAioStreamsRouter } from './routes/aiostreams';
import { createAuthRouter } from './routes/auth';
import { createCatalogRouter } from './routes/catalog';
import { createCreditsRouter } from './routes/credits';
import { createDownloadsRouter } from './routes/downloads';
import { createEmailTestRouter } from './routes/email-test';
import { createExternalSourcesRouter } from './routes/external-sources';
import { createFilesRouter } from './routes/files';
import {
  createJellyfinAdminRouter,
  createJellyfinTestRouter,
  createLibraryRouter,
} from './routes/jellyfin';
import { createNotificationTargetsRouter } from './routes/notification-targets';
import { createNotificationsRouter } from './routes/notifications';
import { createOpenListRouter } from './routes/openlist';
import { createOpenListTestRouter } from './routes/openlist-test';
import { createOpenSubtitlesTestRouter } from './routes/opensubtitles-test';
import { createOutboxRouter } from './routes/outbox';
import { createProvidersRouter } from './routes/providers';
import { createRequestsRouter } from './routes/requests';
import { createSettingsRouter, getKnownSecrets, getRawSettings } from './routes/settings';
import { createSourcePickerPreferencesRouter } from './routes/source-picker-preferences';
import { createSubtitlesRouter } from './routes/subtitles';
import { createUsersRouter } from './routes/users';
import { redactSecrets, sanitizeErrorMessage } from './security/redact';
import { AioStreamsError, AioStreamsService, type SourceFingerprint } from './services/aiostreams';
import {
  Aria2Adapter,
  UnconfiguredDownloaderAdapter,
  type DownloaderAdapter,
} from './services/aria2';
import { CinemetaService, type FetchLike } from './services/cinemeta';
import { CreditsService } from './services/credits';
import {
  DownloadError,
  DownloadManager,
  DownloadSourceResolverRegistry,
} from './services/downloader';
import { EpisodeMapperService } from './services/episode-mapper';
import { getCanonicalMediaRoots, getEffectiveMediaRoots } from './services/filesystem';
import { JellyfinAvailabilityCache } from './services/jellyfin';
import {
  NotificationsService,
  type OnDeliveriesQueuedCallback,
} from './services/notifications';
import { NotificationDigestService } from './services/notification-digest';
import { EmailNotifier } from './services/notifiers/email';
import type { EmailProviderFactory, SmtpTransportFactory } from './services/notifiers/email-providers';
import { NotifierRegistry } from './services/notifiers/registry';
import { OpenListError, OpenListService } from './services/openlist';
import { createAioStreamsProvider } from './services/providers/aiostreams-provider';
import { createDirectUrlProvider } from './services/providers/direct-url-provider';
import { createOpenListProvider } from './services/providers/openlist-provider';
import { FulfillmentProviderRegistry } from './services/providers/registry';
import { RequestsService, reconcileRequestsOnStartup } from './services/requests';
import { OpenSubtitlesProvider } from './services/subtitles/opensubtitles';
import type { SubtitleProvider } from './services/subtitles/provider';
import { SubtitlesService } from './services/subtitles/service';

export interface ReadinessCheckResult {
  ok: boolean;
  detail?: string;
}

export type ReadinessCheck = () => ReadinessCheckResult | Promise<ReadinessCheckResult>;

export function checkStorageReadiness(
  config: AppConfig,
  db?: Database,
  denylistedSystemRoots?: readonly string[],
): ReadinessCheckResult {
  const mediaDirs = config.mediaRootsExplicit
    ? getCanonicalMediaRoots(config.mediaRoots)
    : db
      ? getEffectiveMediaRoots(db, config, denylistedSystemRoots)
      : [];

  for (const mediaDir of mediaDirs) {
    if (mediaDir === path.sep) {
      return { ok: false, detail: 'Filesystem root cannot be used as a media root' };
    }
  }

  const dirsToCheck = [config.configDir, ...mediaDirs];
  for (const dir of dirsToCheck) {
    try {
      const resolved = realpathSync(dir);
      if (resolved === path.sep || !statSync(resolved).isDirectory()) {
        return { ok: false, detail: 'Configured storage path is not a directory' };
      }
      accessSync(resolved, fsConstants.R_OK | fsConstants.W_OK);
    } catch {
      return { ok: false, detail: 'Configured storage path is unavailable or not writable' };
    }
  }
  return { ok: true };
}

export interface AppRuntimeContext {
  config: AppConfig;
  db: Database;
  eventBus: DomainEventBus;
  outboxWorker: OutboxWorker;
  rateLimiter: AuthRateLimiter;
  cinemetaService: CinemetaService;
  aiostreamsService: AioStreamsService;
  creditsService: CreditsService;
  notifierRegistry: NotifierRegistry;
  emailNotifier: EmailNotifier;
  notificationDigestService: NotificationDigestService;
  notificationsService: NotificationsService;
  downloadManager: DownloadManager;
  openlistService: OpenListService;
  providerRegistry: FulfillmentProviderRegistry;
  episodeMapperService: EpisodeMapperService;
  subtitleProvider: SubtitleProvider;
  subtitlesService: SubtitlesService;
  requestsService: RequestsService;
  sseBroker: SseBroker;
  jellyfinAvailabilityCache: JellyfinAvailabilityCache;
}

export interface AppRuntime extends AppRuntimeContext {
  app: Hono;
  close: () => void;
}

export interface CreateAppOptions {
  config?: AppConfig;
  db?: Database;
  dbPath?: string;
  eventBus?: DomainEventBus;
  outboxWorker?: OutboxWorker;
  rateLimiter?: AuthRateLimiter;
  fetchFn?: FetchLike;
  cinemetaService?: CinemetaService;
  aiostreamsService?: AioStreamsService;
  creditsService?: CreditsService;
  notifierRegistry?: NotifierRegistry;
  emailNotifier?: EmailNotifier;
  emailProviderFactory?: EmailProviderFactory;
  emailFetchFn?: typeof fetch;
  createSmtpTransport?: SmtpTransportFactory;
  notificationDigestService?: NotificationDigestService;
  digestNow?: () => number;
  notificationsService?: NotificationsService;
  isNotificationChannelEnabled?: (channel: string) => boolean;
  getStaticAdminNotificationTargets?: (channel: string) => readonly string[];
  onNotificationDeliveriesQueued?: OnDeliveriesQueuedCallback;
  downloaderAdapter?: DownloaderAdapter;
  downloadManager?: DownloadManager;
  openlistService?: OpenListService;
  providerRegistry?: FulfillmentProviderRegistry;
  openlistFetch?: typeof fetch;
  episodeMapperService?: EpisodeMapperService;
  probeFetch?: typeof fetch;
  externalSubtitleFetch?: typeof fetch;
  opensubtitlesFetch?: typeof fetch;
  subtitleProvider?: SubtitleProvider;
  subtitlesService?: SubtitlesService;
  subtitleBatchDelayMs?: number;
  requestsService?: RequestsService;
  sseBroker?: SseBroker;
  sseOptions?: {
    heartbeatIntervalMs?: number;
    revalidateIntervalMs?: number;
  };
  jellyfinFetch?: typeof fetch;
  jellyfinAvailabilityCache?: JellyfinAvailabilityCache;
  jellyfinDebounceMs?: number;
  minMediaBytes?: number;
  denylistedSystemRoots?: readonly string[];
  enableStorageReadinessCheck?: boolean;
  startBackgroundWorkers?: boolean;
  sessionCleanupIntervalMs?: number;
  registerRoutes?: (app: Hono, config: AppConfig, context?: AppRuntimeContext) => void;
  readinessChecks?: Record<string, ReadinessCheck>;
}

const SERVER_VERSION: string = (() => {
  const pkgPath = path.resolve(import.meta.dir, '../package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
  return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
})();

const HASHED_ASSET_PATTERN =
  /(?:^|\/)[^/]+[.-](?:[a-f0-9]{8,}|[A-Z0-9]{8,}|(?=[A-Za-z0-9]{8,}\.)[A-Za-z0-9]*\d[A-Za-z0-9]*)\.(?:js|mjs|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|svg|ico|mp4|webm|wasm)$/;

const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.svg',
  '.ico',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.json',
  '.txt',
  '.xml',
  '.wasm',
  '.mp4',
  '.webm',
]);

function extractRawPathname(rawUrl: string): string {
  const withoutHash = rawUrl.split('#')[0] ?? rawUrl;
  const withoutQuery = withoutHash.split('?')[0] ?? withoutHash;
  const schemeIdx = withoutQuery.indexOf('://');
  if (schemeIdx !== -1) {
    const pathStart = withoutQuery.indexOf('/', schemeIdx + 3);
    return pathStart === -1 ? '/' : withoutQuery.slice(pathStart);
  }
  return withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  return targetPath === rootPath || targetPath.startsWith(`${rootPath}${path.sep}`);
}

function isHashedAsset(pathname: string): boolean {
  return HASHED_ASSET_PATTERN.test(pathname);
}

function looksLikeStaticAsset(pathname: string): boolean {
  const ext = path.extname(pathname).toLowerCase();
  return ext.length > 0 && STATIC_ASSET_EXTENSIONS.has(ext);
}

function getContentType(filePath: string, fallbackType: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'application/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.ico':
      return 'image/x-icon';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    case '.woff':
      return 'font/woff';
    default:
      return fallbackType || 'application/octet-stream';
  }
}

function buildFileResponse(
  filePath: string,
  cacheControl: string,
  method: string,
): Response {
  const file = Bun.file(filePath);
  const headers = new Headers({
    'Content-Type': getContentType(filePath, file.type),
    'Cache-Control': cacheControl,
    'Content-Length': String(file.size),
  });

  if (method === 'HEAD') {
    return new Response(null, { status: 200, headers });
  }
  return new Response(file, { status: 200, headers });
}

function resolveStaticRoot(staticDir: string | undefined): string | undefined {
  if (!staticDir || !existsSync(staticDir)) {
    return undefined;
  }
  try {
    const resolved = realpathSync(staticDir);
    return statSync(resolved).isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export function createAppRuntime(options: CreateAppOptions = {}): AppRuntime {
  const config = options.config ?? loadConfig();
  const ownsDb = !options.db;
  const dbPath = options.dbPath ?? path.join(config.configDir, 'bro-watch.db');
  const db =
    options.db ??
    openDatabase(dbPath, {
      backupDir: dbPath === ':memory:' ? undefined : path.join(config.configDir, 'backups'),
    });

  seedAdminFromConfigSync(db, config);
  reconcileRequestsOnStartup(db);

  const getSecrets = () => getKnownSecrets(db, config);
  const eventBus = options.eventBus ?? new DomainEventBus({ getSecrets });
  const outboxWorker =
    options.outboxWorker ?? new OutboxWorker({ db, getSecrets, now: options.digestNow });
  const rateLimiter = options.rateLimiter ?? new AuthRateLimiter();
  const cinemetaService =
    options.cinemetaService ?? new CinemetaService({ fetchFn: options.fetchFn });
  const aiostreamsService =
    options.aiostreamsService ?? new AioStreamsService({ fetchFn: options.fetchFn });
  const creditsService =
    options.creditsService ?? new CreditsService({ db, config, eventBus });
  const emailNotifier =
    options.emailNotifier ??
    new EmailNotifier({
      db,
      config,
      providerFactory: options.emailProviderFactory,
      fetchFn: options.emailFetchFn,
      createSmtpTransport: options.createSmtpTransport,
    });
  const notifierRegistry = options.notifierRegistry ?? new NotifierRegistry();
  if (!notifierRegistry.get(emailNotifier.channel)) {
    notifierRegistry.register(emailNotifier);
  }
  const notificationDigestService =
    options.notificationDigestService ??
    new NotificationDigestService({
      db,
      registry: notifierRegistry,
      outboxWorker,
      now: options.digestNow,
    });
  const notificationsService =
    options.notificationsService ??
    new NotificationsService({
      db,
      config,
      eventBus,
      isChannelEnabled:
        options.isNotificationChannelEnabled ??
        ((channel) => notifierRegistry.isChannelEnabled(channel, getRawSettings(db))),
      getStaticAdminTargets:
        options.getStaticAdminNotificationTargets ??
        ((channel) => (channel === 'email' ? getRawSettings(db).adminEmailRecipients : [])),
      onDeliveriesQueued:
        options.onNotificationDeliveriesQueued ??
        ((channel, bucketKey, audience) => {
          notificationDigestService.scheduleBucket(channel, bucketKey, audience);
        }),
      now: options.digestNow,
    });

  const downloaderAdapter: DownloaderAdapter =
    options.downloaderAdapter ??
    (config.aria2RpcUrl
      ? new Aria2Adapter({
          rpcUrl: config.aria2RpcUrl,
          rpcSecret: config.aria2RpcSecret,
          getSecrets,
        })
      : new UnconfiguredDownloaderAdapter());

  const jellyfinAvailabilityCache =
    options.jellyfinAvailabilityCache ?? new JellyfinAvailabilityCache();

  const openlistService =
    options.openlistService ??
    new OpenListService({
      db,
      config,
      fetchFn: options.openlistFetch,
    });

  const episodeMapperService =
    options.episodeMapperService ??
    new EpisodeMapperService({
      db,
      jellyfinAvailabilityCache,
      jellyfinFetch: options.jellyfinFetch,
    });

  const sourceResolverRegistry = new DownloadSourceResolverRegistry();
  sourceResolverRegistry.register({
    provider: 'openlist',
    resolveRef: async (ref) => {
      try {
        const target = await openlistService.resolveDownloadTarget(ref.path);
        return {
          url: target.url,
          headers: target.headers,
          expectedBytes: target.sizeBytes,
        };
      } catch (err) {
        if (err instanceof OpenListError) {
          throw new DownloadError(
            err.code,
            err.message,
            err.statusCode === 401 ? 403 : err.statusCode,
          );
        }
        throw err;
      }
    },
  });

  const resolveAioStreamsRetry = async (download: Parameters<NonNullable<ConstructorParameters<typeof DownloadManager>[0]['resolveFreshStreamUrl']>>[0]) => {
    const rawSettings = getRawSettings(db);
    const manifestUrl = rawSettings.aiostreamsManifestUrl;
    if (!manifestUrl) return null;

    const stremioId =
      download.mediaType === 'series' && download.seasonKey >= 0 && download.episodeKey >= 0
        ? `${download.imdbId}:${download.seasonKey}:${download.episodeKey}`
        : download.imdbId;

    const fpRaw = (download.sourceFingerprint ?? {}) as Partial<SourceFingerprint>;
    const fingerprint: SourceFingerprint = {
      releaseGroup: typeof fpRaw.releaseGroup === 'string' ? fpRaw.releaseGroup : null,
      resolution: typeof fpRaw.resolution === 'string' ? fpRaw.resolution : null,
      codec: typeof fpRaw.codec === 'string' ? fpRaw.codec : null,
      hdr: Array.isArray(fpRaw.hdr)
        ? fpRaw.hdr.filter((item): item is string => typeof item === 'string')
        : [],
      audio: Array.isArray(fpRaw.audio)
        ? fpRaw.audio.filter((item): item is string => typeof item === 'string')
        : [],
      sizeBytes: typeof fpRaw.sizeBytes === 'number' ? fpRaw.sizeBytes : download.expectedBytes,
      bingeGroup: typeof fpRaw.bingeGroup === 'string' ? fpRaw.bingeGroup : null,
      filename: typeof fpRaw.filename === 'string' ? fpRaw.filename : null,
      cacheStatus: fpRaw.cacheStatus,
    };

    const knownSecrets = [...getSecrets(), manifestUrl];
    try {
      const match = await aiostreamsService.matchSourceForRetry(
        manifestUrl,
        download.mediaType,
        stremioId,
        fingerprint,
        {
          preferCached: rawSettings.cachedOnlyDefault,
          knownSecrets,
        },
      );
      if (!match.matchedStream?.url) return null;
      return {
        url: match.matchedStream.url,
        headers: match.matchedStream.proxyHeaders,
        expectedBytes: match.matchedStream.sizeBytes,
      };
    } catch (err) {
      const safeMessage = sanitizeErrorMessage(err, knownSecrets);
      if (err instanceof AioStreamsError) {
        throw new DownloadError(err.code, safeMessage, err.status);
      }
      throw new DownloadError('UPSTREAM_ERROR', safeMessage, 502);
    }
  };

  sourceResolverRegistry.register({
    provider: 'aiostreams',
    resolveRetry: resolveAioStreamsRetry,
  });

  const providerRegistry = options.providerRegistry ?? new FulfillmentProviderRegistry();
  if (!providerRegistry.has('aiostreams')) {
    providerRegistry.register(
      createAioStreamsProvider({ db, config, aiostreamsService }),
    );
  }
  if (!providerRegistry.has('openlist')) {
    providerRegistry.register(createOpenListProvider({ openlistService }));
  }
  if (!providerRegistry.has('direct_url')) {
    providerRegistry.register(createDirectUrlProvider());
  }

  const downloadManager =
    options.downloadManager ??
    new DownloadManager({
      db,
      config,
      adapter: downloaderAdapter,
      eventBus,
      minMediaBytes: options.minMediaBytes,
      jellyfinDebounceMs: options.jellyfinDebounceMs,
      denylistedSystemRoots: options.denylistedSystemRoots,
      providerRegistry,
      sourceResolverRegistry,
      resolveFreshStreamUrl: resolveAioStreamsRetry,
    });

  const subtitleProvider =
    options.subtitleProvider ??
    new OpenSubtitlesProvider({
      db,
      fetchFn: options.opensubtitlesFetch,
    });

  const subtitlesService =
    options.subtitlesService ??
    new SubtitlesService({
      db,
      config,
      provider: subtitleProvider,
      jellyfinFetch: options.jellyfinFetch,
      jellyfinDebounceMs: options.jellyfinDebounceMs,
      batchDelayMs: options.subtitleBatchDelayMs,
      denylistedSystemRoots: options.denylistedSystemRoots,
    });

  const requestsService =
    options.requestsService ??
    new RequestsService({
      db,
      config,
      downloadManager,
      eventBus,
      creditsService,
      subtitlesService,
      openlistService,
      providerRegistry,
      externalSubtitleFetch: options.externalSubtitleFetch ?? options.openlistFetch,
      jellyfinFetch: options.jellyfinFetch,
      jellyfinAvailabilityCache,
      jellyfinDebounceMs: options.jellyfinDebounceMs,
      denylistedSystemRoots: options.denylistedSystemRoots,
    });

  const sseBroker =
    options.sseBroker ??
    new SseBroker({
      db,
      eventBus,
      heartbeatIntervalMs: options.sseOptions?.heartbeatIntervalMs,
      revalidateIntervalMs: options.sseOptions?.revalidateIntervalMs,
    });

  const unregisterJellyfin = registerJellyfinListener({
    db,
    config,
    denylistedSystemRoots: options.denylistedSystemRoots,
    eventBus,
    outboxWorker,
    availabilityCache: jellyfinAvailabilityCache,
    fetchFn: options.jellyfinFetch,
    debounceMs: options.jellyfinDebounceMs,
  });

  const runtimeContext: AppRuntimeContext = {
    config,
    db,
    eventBus,
    outboxWorker,
    rateLimiter,
    cinemetaService,
    aiostreamsService,
    creditsService,
    notifierRegistry,
    emailNotifier,
    notificationDigestService,
    notificationsService,
    downloadManager,
    openlistService,
    providerRegistry,
    episodeMapperService,
    subtitleProvider,
    subtitlesService,
    requestsService,
    sseBroker,
    jellyfinAvailabilityCache,
  };

  let closed = false;
  let sessionCleanupTimer: ReturnType<typeof setInterval> | null = null;
  if (options.startBackgroundWorkers) {
    outboxWorker.start();
    void downloadManager
      .reconcileOnStartup()
      .catch((err) => {
        console.error(`[downloader] Startup reconcile error: ${redactSecrets(err, getSecrets())}`);
      })
      .finally(() => {
        if (!closed) {
          downloadManager.start();
        }
      });

    const cleanupMs = options.sessionCleanupIntervalMs ?? 15 * 60 * 1000;
    cleanupExpiredSessions(db);
    sessionCleanupTimer = setInterval(() => {
      try {
        cleanupExpiredSessions(db);
      } catch (err) {
        console.error(`[auth] Session cleanup error: ${redactSecrets(err, getSecrets())}`);
      }
    }, cleanupMs);
  }

  const app = new Hono();

  app.onError((err, c) => {
    const safeLog = redactSecrets(err, getSecrets());
    console.error(`[server] Unhandled error: ${safeLog}`);
    return c.json({ error: 'Internal server error' }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true }, 200));
  app.get('/api/info', (c) =>
    c.json({ app: 'bro-watch', version: SERVER_VERSION, apiVersion: 1 }, 200),
  );

  const aria2Enabled = Boolean(config.aria2RpcUrl || options.downloaderAdapter);
  const mergedReadinessChecks: Record<string, ReadinessCheck> = {
    database: () => checkDatabaseHealth(db),
    ...(options.enableStorageReadinessCheck
      ? {
          storage: () => checkStorageReadiness(config, db, options.denylistedSystemRoots),
        }
      : {}),
    ...(aria2Enabled ? { aria2: () => downloaderAdapter.ping() } : {}),
    ...(options.readinessChecks ?? {}),
  };

  app.get('/api/ready', async (c) => {
    const checks: Record<string, ReadinessCheckResult> = {};
    let allOk = true;

    for (const [name, check] of Object.entries(mergedReadinessChecks)) {
      try {
        const result = await check();
        checks[name] = result;
        if (!result.ok) {
          allOk = false;
        }
      } catch {
        checks[name] = { ok: false, detail: 'Check failed' };
        allOk = false;
      }
    }

    return c.json({ ok: allOk, checks }, allOk ? 200 : 503);
  });

  app.use('/api/*', createCsrfGuard(config));
  app.use('/api/*', createSessionSlideMiddleware(config));

  app.route('/api/auth', createAuthRouter({ db, config, rateLimiter, eventBus }));
  app.route('/api/users', createUsersRouter({ db, eventBus, creditsService }));
  app.route('/api/credits', createCreditsRouter({ db, creditsService }));
  app.route(
    '/api/me/notification-targets',
    createNotificationTargetsRouter({ db, notificationsService }),
  );
  app.route(
    '/api/me/source-picker-preferences',
    createSourcePickerPreferencesRouter({ db }),
  );
  app.route('/api/notifications', createNotificationsRouter({ db, notificationsService }));
  app.route(
    '/api/settings/test-jellyfin',
    createJellyfinTestRouter({ db, fetchFn: options.jellyfinFetch }),
  );
  app.route(
    '/api/settings/test-email',
    createEmailTestRouter({ db, config, emailNotifier }),
  );
  app.route(
    '/api/settings/test-opensubtitles',
    createOpenSubtitlesTestRouter({ db, subtitleProvider }),
  );
  app.route(
    '/api/settings/test-openlist',
    createOpenListTestRouter({ db, openlistService }),
  );
  app.route(
    '/api/providers',
    createProvidersRouter({
      db,
      providerRegistry,
      onProviderLimitsChanged: () =>
        downloadManager.syncEngineSettings({ enforceConcurrency: true }),
    }),
  );
  app.route(
    '/api/openlist',
    createOpenListRouter({ db, openlistService }),
  );
  app.route(
    '/api/external',
    createExternalSourcesRouter({
      db,
      config,
      episodeMapperService,
      openlistService,
      providerRegistry,
      probeFetch: options.probeFetch,
      externalSubtitleFetch: options.externalSubtitleFetch ?? options.openlistFetch,
      jellyfinDebounceMs: options.jellyfinDebounceMs,
      denylistedSystemRoots: options.denylistedSystemRoots,
    }),
  );
  app.route(
    '/api/settings',
    createSettingsRouter({
      db,
      config,
      denylistedSystemRoots: options.denylistedSystemRoots,
      onJellyfinSettingsChanged: () => jellyfinAvailabilityCache.clear(),
      onDownloaderSettingsChanged: () =>
        downloadManager.syncEngineSettings({ enforceConcurrency: true }),
      onCreditsConfigChanged: (enabled) =>
        eventBus.emit('credits.config_updated', { enabled }),
      onEmailConfigChanged: (enabled) =>
        eventBus.emit('email.config_updated', { enabled }),
      onDigestSettingsChanged: (changed) =>
        notificationDigestService.recalculatePendingJobs(changed),
      onOpensubtitlesSettingsChanged: () => subtitleProvider.invalidateAuthCache?.(),
    }),
  );
  app.route(
    '/api/jellyfin',
    createJellyfinAdminRouter({
      db,
      fetchFn: options.jellyfinFetch,
      availabilityCache: jellyfinAvailabilityCache,
    }),
  );
  app.route(
    '/api/library',
    createLibraryRouter({
      db,
      fetchFn: options.jellyfinFetch,
      availabilityCache: jellyfinAvailabilityCache,
    }),
  );
  app.route(
    '/api/files',
    createFilesRouter({
      db,
      config,
      denylistedSystemRoots: options.denylistedSystemRoots,
    }),
  );
  app.route(
    '/api/downloads',
    createDownloadsRouter({
      db,
      config,
      downloadManager,
      sseBroker,
      subtitlesService,
      requestsService,
      openlistService,
      providerRegistry,
      externalSubtitleFetch: options.externalSubtitleFetch ?? options.openlistFetch,
      jellyfinDebounceMs: options.jellyfinDebounceMs,
      denylistedSystemRoots: options.denylistedSystemRoots,
    }),
  );
  app.route('/api/subtitles', createSubtitlesRouter({ db, subtitlesService }));
  app.route('/api/requests', createRequestsRouter({ db, requestsService, sseBroker }));
  app.route('/api/outbox', createOutboxRouter({ db }));
  app.route('/api/catalog', createCatalogRouter({ db, cinemetaService }));
  app.route(
    '/api',
    createAioStreamsRouter({ db, config, aiostreamsService, providerRegistry }),
  );

  options.registerRoutes?.(app, config, runtimeContext);

  app.all('/api', (c) => c.json({ error: 'Not found' }, 404));
  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  const staticRoot = resolveStaticRoot(config.staticDir);
  if (staticRoot) {
    const indexFilePath = path.join(staticRoot, 'index.html');

    app.all('*', (c) => {
      const method = c.req.method.toUpperCase();
      if (method !== 'GET' && method !== 'HEAD') {
        return c.json({ error: 'Method not allowed' }, 405);
      }

      const rawPathname = extractRawPathname(c.req.raw.url);
      if (
        rawPathname.includes('\0') ||
        /%00/i.test(rawPathname) ||
        rawPathname.includes('\\') ||
        /%5c/i.test(rawPathname)
      ) {
        return c.json({ error: 'Invalid path' }, 400);
      }

      const rawSegments = rawPathname.split('/');
      if (rawSegments.some((seg) => seg === '..' || /^%2e%2e$/i.test(seg))) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(rawPathname);
      } catch {
        return c.json({ error: 'Invalid path' }, 400);
      }

      if (decodedPathname.includes('\0') || decodedPathname.includes('\\')) {
        return c.json({ error: 'Invalid path' }, 400);
      }

      if (decodedPathname.split('/').some((seg) => seg === '..')) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      if (decodedPathname === '/api' || decodedPathname.startsWith('/api/')) {
        return c.json({ error: 'Not found' }, 404);
      }

      const relativePath = decodedPathname.replace(/^\/+/, '');
      const candidatePath = path.resolve(staticRoot, relativePath);
      if (!isWithinRoot(candidatePath, staticRoot)) {
        return c.json({ error: 'Forbidden' }, 403);
      }

      if (relativePath.length > 0) {
        let lstat;
        try {
          lstat = lstatSync(candidatePath);
        } catch {
          lstat = undefined;
        }

        if (lstat) {
          let realFilePath: string;
          try {
            realFilePath = realpathSync(candidatePath);
          } catch {
            return c.json({ error: 'Forbidden' }, 403);
          }

          if (!isWithinRoot(realFilePath, staticRoot)) {
            return c.json({ error: 'Forbidden' }, 403);
          }

          const targetStat = statSync(realFilePath);
          if (targetStat.isFile()) {
            const cacheControl =
              realFilePath === indexFilePath
                ? 'no-cache'
                : isHashedAsset(decodedPathname)
                  ? 'public, max-age=31536000, immutable'
                  : 'public, max-age=3600';
            return buildFileResponse(realFilePath, cacheControl, method);
          }
        } else if (looksLikeStaticAsset(decodedPathname)) {
          return c.json({ error: 'Not found' }, 404);
        }
      }

      if (existsSync(indexFilePath)) {
        let realIndexPath: string;
        try {
          realIndexPath = realpathSync(indexFilePath);
        } catch {
          return c.json({ error: 'Not found' }, 404);
        }
        if (!isWithinRoot(realIndexPath, staticRoot)) {
          return c.json({ error: 'Forbidden' }, 403);
        }
        return buildFileResponse(realIndexPath, 'no-cache', method);
      }

      return c.json({ error: 'Not found' }, 404);
    });
  }

  const close = () => {
    if (closed) return;
    closed = true;
    downloadManager.stop();
    sseBroker.close();
    notificationsService.close();
    unregisterJellyfin();
    outboxWorker.stop();
    if (sessionCleanupTimer) {
      clearInterval(sessionCleanupTimer);
      sessionCleanupTimer = null;
    }
    if (ownsDb) {
      try {
        db.run('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch {
        // Best-effort WAL checkpoint before closing
      }
      try {
        db.close();
      } catch {
        // Ignore if already closed
      }
    }
  };

  return {
    app,
    ...runtimeContext,
    close,
  };
}

export function createApp(options: CreateAppOptions = {}): Hono {
  return createAppRuntime(options).app;
}

if (import.meta.main) {
  const config = loadConfig();
  const runtime = createAppRuntime({
    config,
    startBackgroundWorkers: true,
    enableStorageReadinessCheck: true,
  });
  const server = Bun.serve({
    port: config.port,
    idleTimeout: 0,
    fetch: runtime.app.fetch,
  });
  console.log(`bro-watch server listening on http://127.0.0.1:${server.port}`);

  const shutdown = () => {
    server.stop(true);
    runtime.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
