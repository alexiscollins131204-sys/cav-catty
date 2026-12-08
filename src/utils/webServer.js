const express = require('express');

function buildHealthStatus(client = null, lastDiscordErrorOrState = null) {
  const discordReady = Boolean(client && typeof client.isReady === 'function' && client.isReady());
  const state = typeof lastDiscordErrorOrState === 'object' && lastDiscordErrorOrState !== null
    ? lastDiscordErrorOrState
    : { lastDiscordError: lastDiscordErrorOrState || null };

  const lastDiscordError = state.lastDiscordError || null;
  const retryAfterRemainingSeconds = Number(state.retryAfterRemainingSeconds || 0);
  const invalidRequests10m = Number(state.invalidRequests10m || 0);
  const wsStatus = client?.ws?.status ?? null;
  const wsPingMs = Number.isFinite(client?.ws?.ping) ? client.ws.ping : null;

  return {
    status: discordReady ? 'online' : 'degraded',
    discordReady,
    bot: 'CAV Catty',
    botTag: client?.user?.tag || null,
    wsStatus,
    wsPingMs,
    uptimeSeconds: Math.floor(process.uptime()),
    retryAfterRemainingSeconds,
    invalidRequests10m,
    lastDiscordError,
    gateway: {
      ready: discordReady,
      wsStatus,
      wsPingMs,
      lastReadyAt: state.gateway?.lastReadyAt || null,
      lastDisconnectAt: state.gateway?.lastDisconnectAt || null,
      disconnectCount: Number(state.gateway?.disconnectCount || 0),
      resumeCount: Number(state.gateway?.resumeCount || 0)
    },
    rest: {
      rateLimited: Boolean(state.rateLimited || retryAfterRemainingSeconds > 0),
      retryAfterRemainingSeconds,
      invalidRequests10m,
      lastDiscordError
    },
    database: state.database || null,
    eventQueue: state.eventQueue || null,
    voice: state.voice || null,
    timestamp: new Date().toISOString(),
    message: discordReady
      ? '✅ CAV Catty đang hoạt động!'
      : '⚠️ Web server đang chạy nhưng Discord bot chưa kết nối!'
  };
}

function startWebServer(client = null, getDiagnostics = () => null) {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.get('/', (req, res) => {
    const payload = buildHealthStatus(client, getDiagnostics());
    res.status(200).send(
      payload.discordReady
        ? '🐱 CAV Catty Bot đang hoạt động!'
        : `⚠️ CAV Catty web đang chạy nhưng Discord chưa kết nối (${payload.lastDiscordError || 'đang chờ kết nối...'})`
    );
  });

  app.get('/ping', (req, res) => {
    const payload = buildHealthStatus(client, getDiagnostics());
    res.status(payload.discordReady ? 200 : 503).json(payload);
  });

  app.listen(PORT, () => {
    console.log(`🌐 CAV Catty web server đang chạy trên port ${PORT}`);
  });
}

startWebServer.buildHealthStatus = buildHealthStatus;
module.exports = startWebServer;
