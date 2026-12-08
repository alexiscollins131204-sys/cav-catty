const INVALID_REQUEST_WINDOW_MS = 10 * 60 * 1000;
const INVALID_REQUEST_WARN_THRESHOLD = 200;
const FATAL_CLOSE_CODES = new Set([4004, 4014]);

function isFatalAuthError(error) {
  if (!error) return false;
  return (
    error.code === 'TokenInvalid' ||
    error.code === 4004 ||
    error.status === 401 ||
    /invalid token/i.test(error.message || '')
  );
}

/**
 * Tracks 401/403/429 invalid responses inside Discord's 10-minute sliding window
 * (10,000 invalid requests / 10m per IP) and tracks active Retry-After deadlines.
 */
class InvalidRequestTracker {
  constructor({
    windowMs = INVALID_REQUEST_WINDOW_MS,
    warnThreshold = INVALID_REQUEST_WARN_THRESHOLD
  } = {}) {
    this.windowMs = windowMs;
    this.warnThreshold = warnThreshold;
    this.timestamps = [];
    this.rateLimitUntil = 0;
    this.lastDiscordError = null;
    this.warnedThisWindow = false;
  }

  prune(nowMs = Date.now()) {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0] <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length < this.warnThreshold) {
      this.warnedThisWindow = false;
    }
  }

  recordHttpResponse(
    { status, method = 'GET', path = '', retryAfterSeconds = 0, scope = 'user', cfRay = null },
    nowMs = Date.now()
  ) {
    this.prune(nowMs);

    const countsTowardInvalidLimit =
      status === 401 ||
      status === 403 ||
      (status === 429 && scope !== 'shared');

    if (countsTowardInvalidLimit) {
      this.timestamps.push(nowMs);
    }

    if (status === 429 && retryAfterSeconds > 0) {
      this.rateLimitUntil = Math.max(this.rateLimitUntil, nowMs + retryAfterSeconds * 1000);
    }

    if (status === 429 || status === 401 || status === 403 || status >= 500) {
      this.lastDiscordError = `REST HTTP ${status} on ${method} ${path}${retryAfterSeconds ? ` (Retry-After: ${retryAfterSeconds}s)` : ''}${cfRay ? ` [cf-ray: ${cfRay}]` : ''}`;
    }

    const shouldWarn = countsTowardInvalidLimit && this.timestamps.length >= this.warnThreshold && !this.warnedThisWindow;
    if (shouldWarn) {
      this.warnedThisWindow = true;
    }

    return {
      invalidCount10m: this.timestamps.length,
      shouldWarn
    };
  }

  recordRateLimitEvent({ route = '', retryAfterMs = 0, scope = 'user', method = 'GET', global = false }, nowMs = Date.now()) {
    this.prune(nowMs);
    if (retryAfterMs > 0) {
      this.rateLimitUntil = Math.max(this.rateLimitUntil, nowMs + retryAfterMs);
    }
    this.lastDiscordError = `REST 429 (${method} ${route}, retryAfter=${retryAfterMs}ms, global=${global}, scope=${scope})`;
  }

  getRetryAfterRemainingSeconds(nowMs = Date.now()) {
    if (!this.rateLimitUntil || this.rateLimitUntil <= nowMs) return 0;
    return Math.ceil((this.rateLimitUntil - nowMs) / 1000);
  }

  isRateLimited(nowMs = Date.now()) {
    return this.getRetryAfterRemainingSeconds(nowMs) > 0;
  }

  getSnapshot(nowMs = Date.now()) {
    this.prune(nowMs);
    return {
      invalidRequests10m: this.timestamps.length,
      retryAfterRemainingSeconds: this.getRetryAfterRemainingSeconds(nowMs),
      rateLimited: this.isRateLimited(nowMs),
      lastDiscordError: this.lastDiscordError
    };
  }
}

/**
 * Single-attempt login guard per Node.js process:
 * prevents concurrent/repeated client.login() calls and halts retries if token auth fails (401/4004).
 */
function createLoginController({ client, getToken, tracker = new InvalidRequestTracker(), logger = console }) {
  let loginStarted = false;
  let authFailed = false;

  async function loginBot() {
    if (authFailed) {
      logger.error('[LOGIN] Token Discord không hợp lệ trước đó, bỏ qua để bảo vệ giới hạn Invalid Request.');
      return { started: false, reason: 'auth_failed' };
    }

    if (loginStarted) {
      logger.warn('[LOGIN] Login đã được khởi tạo, bỏ qua.');
      return { started: false, reason: 'already_started' };
    }

    loginStarted = true;

    try {
      logger.log('[LOGIN] Đang kết nối Discord...');
      await client.login(getToken());
      return { started: true };
    } catch (error) {
      logger.error('[LOGIN ERROR]', error);
      tracker.lastDiscordError = error.message;
      if (isFatalAuthError(error)) {
        authFailed = true;
        logger.error('❌ [AUTH FATAL] Token Discord bị từ chối (401/4004). Không tự retry.');
      }
      throw error;
    }
  }

  return {
    loginBot,
    getState: () => ({
      loginStarted,
      authFailed,
      ...tracker.getSnapshot()
    }),
    markAuthFailed: reason => {
      authFailed = true;
      if (reason) tracker.lastDiscordError = reason;
    }
  };
}

/**
 * Attach Gateway + REST monitoring listeners without overriding discord.js internal backoff/resume.
 */
function attachGatewayDiagnostics(
  client,
  { tracker, loginController, onDisconnect = null, onResume = null, enableVerboseDebug = true, logger = console }
) {
  let disconnectCount = 0;
  let resumeCount = 0;
  let lastDisconnectAt = null;
  let lastReadyAt = null;

  client.on('clientReady', () => {
    lastReadyAt = new Date().toISOString();
  });

  client.on('error', err => {
    tracker.lastDiscordError = err.message;
    logger.error('❌ [Discord Client Error]:', err.message);
  });

  client.on('warn', info => {
    logger.warn(`[DISCORD WARN] ${info}`);
  });

  client.on('shardError', (error, shardId) => {
    tracker.lastDiscordError = error.message;
    logger.error(`[GATEWAY ERROR] Shard ${shardId}:`, error);
  });

  client.on('shardDisconnect', (event, shardId) => {
    const code = event?.code ?? 'unknown';
    disconnectCount += 1;
    lastDisconnectAt = new Date().toISOString();
    tracker.lastDiscordError = `Shard ${shardId} disconnected: ${code}`;
    logger.error('[GATEWAY DISCONNECT]', {
      shardId,
      code,
      reason: event?.reason
    });
    if (typeof onDisconnect === 'function') {
      Promise.resolve(onDisconnect({ shardId, code })).catch(err => {
        logger.error('[GATEWAY onDisconnect Error]:', err);
      });
    }
    if (code === 4004) {
      loginController.markAuthFailed('Shard closed with 4004 (Authentication failed)');
    } else if (code === 4014) {
      logger.error('❌ [GATEWAY 4014] Thiếu Privileged Gateway Intent (hãy kiểm tra Message Content Intent trong Discord Developer Portal).');
    } else if (FATAL_CLOSE_CODES.has(code)) {
      logger.error(`❌ [GATEWAY FATAL] Đóng kết nối với mã ${code}.`);
    }
  });

  client.on('shardReconnecting', shardId => {
    logger.warn(`[GATEWAY] Shard ${shardId} reconnecting`);
  });

  client.on('shardResume', (shardId, replayedEvents) => {
    tracker.lastDiscordError = null;
    resumeCount += 1;
    logger.log(`[GATEWAY] Shard ${shardId} resumed. Events: ${replayedEvents}`);
    if (typeof onResume === 'function') {
      Promise.resolve(onResume({ shardId, replayedEvents })).catch(err => {
        logger.error('[GATEWAY onResume Error]:', err);
      });
    }
  });

  client.on('debug', info => {
    if (!enableVerboseDebug || /Provided token:/i.test(info)) return;
    logger.log(`[DISCORD DEBUG] ${info}`);
  });

  client.rest.on('rateLimited', info => {
    tracker.recordRateLimitEvent({
      route: info.route,
      method: info.method,
      retryAfterMs: info.retryAfter,
      global: info.global,
      scope: info.scope
    });

    logger.error('[DISCORD RATE LIMIT]', {
      route: info.route,
      method: info.method,
      retryAfter: info.retryAfter,
      global: info.global,
      scope: info.scope
    });

    if (info.route?.includes('gateway/bot')) {
      logger.error('[GATEWAY] Đang bị giới hạn request lấy Gateway.');
    }
  });

  client.rest.on('response', (req, res) => {
    if (!res || res.status < 400) return;

    const retryHeader = res.headers?.get?.('retry-after');
    const retryAfterSeconds = retryHeader ? Number(retryHeader) || 0 : 0;
    const scope = res.headers?.get?.('x-ratelimit-scope') || 'user';
    const cfRay = res.headers?.get?.('cf-ray') || null;

    const recorded = tracker.recordHttpResponse({
      status: res.status,
      method: req.method,
      path: req.path,
      retryAfterSeconds,
      scope,
      cfRay
    });

    if (res.status === 401) {
      loginController.markAuthFailed('REST HTTP 401 Unauthorized');
    }

    if (res.status === 429 || res.status === 401 || res.status === 403 || res.status >= 500) {
      logger.warn(`⚠️ [Discord REST Error] ${tracker.lastDiscordError}`);
    }

    if (recorded.shouldWarn) {
      logger.error(
        `🚨 [INVALID REQUEST GUARD] Đã ghi nhận ${recorded.invalidCount10m} lỗi 401/403/429 trong 10 phút gần nhất (ngưỡng Discord: 10.000/10p).`
      );
    }
  });

  client.rest.on('restDebug', info => {
    if (/429|rate.?limit|retry|timeout|error|waiting/i.test(info) && !/token/i.test(info)) {
      logger.warn(`[Discord REST Debug] ${info}`);
    }
  });

  return {
    getStats: () => ({
      disconnectCount,
      resumeCount,
      lastDisconnectAt,
      lastReadyAt
    })
  };
}

module.exports = {
  INVALID_REQUEST_WINDOW_MS,
  INVALID_REQUEST_WARN_THRESHOLD,
  isFatalAuthError,
  InvalidRequestTracker,
  createLoginController,
  attachGatewayDiagnostics
};
