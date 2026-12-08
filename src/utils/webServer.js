const express = require('express');

function buildHealthStatus(client = null, lastDiscordError = null) {
  const discordReady = Boolean(client && typeof client.isReady === 'function' && client.isReady());
  return {
    status: discordReady ? 'online' : 'degraded',
    discordReady,
    bot: 'CAV Catty',
    botTag: client?.user?.tag || null,
    wsStatus: client?.ws?.status ?? null,
    wsPingMs: Number.isFinite(client?.ws?.ping) ? client.ws.ping : null,
    uptimeSeconds: Math.floor(process.uptime()),
    lastDiscordError: lastDiscordError || null,
    timestamp: new Date().toISOString(),
    message: discordReady
      ? '✅ CAV Catty đang hoạt động!'
      : '⚠️ Web server đang chạy nhưng Discord bot chưa kết nối!'
  };
}

function startWebServer(client = null, getLastDiscordError = () => null) {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.get('/', (req, res) => {
    const payload = buildHealthStatus(client, getLastDiscordError());
    res.status(200).send(
      payload.discordReady
        ? '🐱 CAV Catty Bot đang hoạt động!'
        : `⚠️ CAV Catty web đang chạy nhưng Discord chưa kết nối (${payload.lastDiscordError || 'đang đăng nhập...'})`
    );
  });

  app.get('/ping', (req, res) => {
    const payload = buildHealthStatus(client, getLastDiscordError());
    res.status(payload.discordReady ? 200 : 503).json(payload);
  });

  app.listen(PORT, () => {
    console.log(`🌐 CAV Catty web server đang chạy trên port ${PORT}`);
  });
}

startWebServer.buildHealthStatus = buildHealthStatus;
module.exports = startWebServer;
