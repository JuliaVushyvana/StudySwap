// Точка збирання застосунку: створює репозиторії й сервіси модулів і підключає роути.

const express = require('express');
const cors = require('cors');

const { createUserRepository } = require('./service/access/userRepository');
const { createRevokedTokenRepository } = require('./service/access/revokedTokenRepository');
const { createAccessService, accessPolicy } = require('./service/access/accessService');
const { createIdentityService } = require('./service/access/identityService');
const { createTokenService } = require('./service/access/tokenService');
const { createPasswordHasher } = require('./service/access/passwordHasher');
const { createFileRepository } = require('./service/storage/fileRepository');
const { createStorageService } = require('./service/storage/storageService');
const { createFileStore } = require('./service/storage/fileStore');
const { createFilesRouter } = require('./api/storage/filesRouter');
const { createMaterialRepository } = require('./service/catalog/materialRepository');
const { createMaterialService } = require('./service/catalog/materialService');
const { createCommentRepository } = require('./service/discussion/commentRepository');
const { createCommentService } = require('./service/discussion/commentService');
const { createNotificationRepository } = require('./service/notifications/notificationRepository');
const { createNotificationService } = require('./service/notifications/notificationService');
const { createReportRepository } = require('./service/moderation/reportRepository');
const { createReportService } = require('./service/moderation/reportService');
const { createIdempotencyRepository } = require('./service/idempotency/idempotencyRepository');
const { createIdempotencyService } = require('./service/idempotency/idempotencyService');
const { createHealthService, databaseProbe } = require('./service/health/healthService');

const { requestId } = require('./api/middleware/requestId');
const { authenticate } = require('./api/middleware/auth');
const { errorHandler, notFound } = require('./api/middleware/errorHandler');
const { createRateLimiter } = require('./api/middleware/rateLimit');
const { requestTimeout } = require('./api/middleware/timeout');
const { createFaultInjection, createChaos } = require('./api/middleware/faultInjection');
const { requestTelemetry, appContext } = require('./api/middleware/telemetry');
const { createAuthRouter } = require('./api/access/authRouter');
const { createUsersRouter } = require('./api/access/usersRouter');
const { createProfileService } = require('./service/access/profileService');
const { createRoleService } = require('./service/access/roleService');
const { createMaterialsRouter } = require('./api/catalog/materialsRouter');
const { createCommentsRouter } = require('./api/discussion/commentsRouter');
const { createNotificationsRouter } = require('./api/notifications/notificationsRouter');
const { createReportsRouter } = require('./api/moderation/reportsRouter');
const { createHealthRouter } = require('./api/health/healthRouter');
const { seed } = require('./seed');
const { config: defaultConfig } = require('./config');

function createApp(db, config = defaultConfig) {
  const userRepository = createUserRepository(db);
  const revokedTokenRepository = createRevokedTokenRepository(db);
  const fileRepository = createFileRepository(db);
  const materialRepository = createMaterialRepository(db);
  const commentRepository = createCommentRepository(db);
  const notificationRepository = createNotificationRepository(db);
  const reportRepository = createReportRepository(db);
  const idempotencyRepository = createIdempotencyRepository(db);
  const fileStore = createFileStore(config.filesDir || defaultConfig.filesDir);
  seed({ userRepository, fileRepository, materialRepository, fileStore }, { adminPassword: config.seedAdminPassword });

  const tokenService = createTokenService({
    secret: config.jwtSecret, ttlSeconds: config.tokenTtlSeconds, revokedTokenRepository,
  });
  const passwordHasher = createPasswordHasher({ rounds: config.bcryptRounds });
  const accessService = createAccessService({ userRepository, tokenService });
  const identityService = createIdentityService({ userRepository, passwordHasher, tokenService });
  const profileService = createProfileService({ userRepository, passwordHasher });
  const roleService = createRoleService({ userRepository });
  const storageService = createStorageService({ fileRepository, accessPolicy, fileStore });
  const idempotencyService = createIdempotencyService({ idempotencyRepository });
  const materialService = createMaterialService({ materialRepository, storageService, idempotencyService, accessPolicy, userDirectory: accessService });
  const notificationService = createNotificationService({ notificationRepository, accessPolicy });
  const commentService = createCommentService({
    commentRepository, materialService, idempotencyService, accessPolicy, notifier: notificationService, userDirectory: accessService,
  });
  const reportService = createReportService({
    reportRepository, materialService, idempotencyService, accessPolicy, notifier: notificationService, userDirectory: accessService,
  });
  const healthService = createHealthService({ probes: { database: databaseProbe(db) } });

  const app = express();
  // requestId перед cors: X-Request-Id потрапляє й у відповіді на preflight (OPTIONS), які cors завершує сам
  app.use(requestId);
  app.use(requestTelemetry);
  // Браузер має право надсилати Idempotency-Key і X-Request-Id та читати X-Request-Id і Retry-After
  app.use(cors({ exposedHeaders: ['X-Request-Id', 'Retry-After'] }));
  app.use(requestTimeout(config.requestTimeoutMs));

  // /health не обмежується лімітом і не ламається штучно: моніторинг має бачити справжній стан
  app.use('/health', createHealthRouter({ healthService }));
  // Фронтенд з того самого домену (один образ на Render): сторінки й скрипти не рахуються в rate limit
  if (config.staticDir) app.use(express.static(config.staticDir));

  app.use(createRateLimiter(config.rateLimit));
  if (config.chaos) app.use(createChaos({}));
  const { fault = {} } = config;
  if (fault.errorRate > 0 || fault.delayMs > 0) app.use(createFaultInjection(fault));
  app.use(express.json());
  app.use(authenticate(accessService));

  app.use('/auth', appContext('identity'), createAuthRouter({ identityService }));
  app.use('/users', appContext('identity'), createUsersRouter({ profileService, roleService, materialService }));
  // Раніше за /materials: коментарі — окремий модуль discussion, а не частина каталогу
  app.use('/materials/:id/comments', appContext('discussion'), createCommentsRouter({ commentService }));
  app.use('/materials', appContext('catalog'), createMaterialsRouter({ materialService }));
  app.use('/reports', appContext('moderation'), createReportsRouter({ reportService }));
  app.use('/notifications', appContext('notifications'), createNotificationsRouter({ notificationService }));
  app.use('/files', appContext('storage'), createFilesRouter({ storageService }));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
