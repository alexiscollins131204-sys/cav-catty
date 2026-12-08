require('dotenv').config();
const dns = require('node:dns');
dns.setDefaultResultOrder('ipv4first');

const { Client, GatewayIntentBits, Collection, ActivityType } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { connectDB, closeDB } = require('./utils/connectDB');
const startWebServer = require('./utils/webServer');
const registerCronJobs = require('./utils/cronJobs');
const { checkCommandAccess } = require('./utils/roleHelper');
const {
  scanActiveVoices,
  startVoiceSyncLoop,
  flushActiveVoiceSessions
} = require('./utils/voiceTracker');

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.MessageContent
  ]
});

client.commands = new Collection();

// ─── TẢI SLASH COMMANDS KHỞI DỰNG ──────────────────────────────
const commandsPath = path.join(__dirname, 'commands');
const commandFolders = fs.readdirSync(commandsPath);

for (const folder of commandFolders) {
  const folderPath = path.join(commandsPath, folder);
  if (fs.statSync(folderPath).isDirectory()) {
    const commandFiles = fs.readdirSync(folderPath).filter(file => file.endsWith('.js'));
    for (const file of commandFiles) {
      const filePath = path.join(folderPath, file);
      const command = require(filePath);
      if ('data' in command && 'execute' in command) {
        client.commands.set(command.data.name, command);
      } else {
        console.warn(`[WARNING] Command tại ${filePath} thiếu 'data' hoặc 'execute'.`);
      }
    }
  }
}

// ─── TẢI SỰ KIỆN (EVENTS) ──────────────────────────────────────
const eventsPath = path.join(__dirname, 'events');
const eventFiles = fs.readdirSync(eventsPath).filter(file => file.endsWith('.js'));

for (const file of eventFiles) {
  const filePath = path.join(eventsPath, file);
  const event = require(filePath);
  if (event.once) {
    client.once(event.name, (...args) => event.execute(...args, client));
  } else {
    client.on(event.name, (...args) => event.execute(...args, client));
  }
}

const rulesCooldowns = new Map();
const RULES_COOLDOWN_MS = 15 * 1000;

// ─── LẮNG NGHE INTERACTION TỪ SLASH COMMANDS ───────────────────
client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  const command = interaction.client.commands.get(interaction.commandName);

  if (!command) {
    console.error(`Không tìm thấy lệnh ${interaction.commandName}.`);
    return;
  }

  try {
    // /rules cho phép mọi thành viên xem thể lệ (có cooldown 15s nếu role thấp hơn bot để chống spam);
    // role được cấp phép riêng (LEADERBOARD_ALLOWED_ROLE_IDS) chỉ được dùng /textleaderboard và /voiceleaderboard;
    // các lệnh còn lại (/checkuser, /competition, /resetall) bắt buộc role cao hơn bot.
    const access = await checkCommandAccess(interaction);
    if (!access.allowed) {
      if (interaction.commandName === 'rules' && interaction.guild) {
        const key = `${interaction.guild.id}:${interaction.user.id}`;
        const now = Date.now();
        const expiresAt = rulesCooldowns.get(key) || 0;
        if (now < expiresAt) {
          const waitSec = Math.ceil((expiresAt - now) / 1000);
          await interaction.reply({
            content: `⏳ Vui lòng đợi **${waitSec}s** trước khi gọi lại \`/rules\`.`,
            ephemeral: true
          });
          return;
        }
        rulesCooldowns.set(key, now + RULES_COOLDOWN_MS);
      } else {
        const botRoleLabel = access.botRoleName ? `**@${access.botRoleName}**` : '**BOT**';
        const message = access.reason === 'dm'
          ? '❌ Lệnh này chỉ sử dụng được trong server Discord.'
          : `🚫 Bạn cần role cao hơn ${botRoleLabel} (hoặc role được cấp phép cho leaderboard) mới gọi được lệnh này!`;
        await interaction.reply({ content: message, ephemeral: true });
        return;
      }
    }

    await command.execute(interaction);
  } catch (error) {
    console.error(`[Lỗi thực thi lệnh ${interaction.commandName}]:`, error);
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: '❌ Đã có lỗi xảy ra khi xử lý lệnh này!', ephemeral: true }).catch(() => {});
    } else {
      await interaction.reply({ content: '❌ Đã có lỗi xảy ra khi xử lý lệnh này!', ephemeral: true }).catch(() => {});
    }
  }
});

// ─── CHẨN ĐOÁN KẾT NỐI DISCORD ─────────────────────────────────
let lastDiscordError = null;

client.on('error', err => {
  lastDiscordError = err.message;
  console.error('❌ [Discord Client Error]:', err.message);
});

client.on('warn', info => {
  console.warn(`[DISCORD WARN] ${info}`);
});

client.on('shardError', (error, shardId) => {
  lastDiscordError = error.message;
  console.error(`[GATEWAY ERROR] Shard ${shardId}:`, error);
});

client.on('shardDisconnect', (event, shardId) => {
  lastDiscordError = `Shard ${shardId} disconnected: ${event?.code ?? 'unknown'}`;
  console.error('[GATEWAY DISCONNECT]', {
    shardId,
    code: event?.code,
    reason: event?.reason
  });
});

client.on('shardReconnecting', shardId => {
  console.warn(`[GATEWAY] Shard ${shardId} reconnecting`);
});

client.on('shardResume', (shardId, replayedEvents) => {
  lastDiscordError = null;
  console.log(`[GATEWAY] Shard ${shardId} resumed. Events: ${replayedEvents}`);
});

client.rest.on('rateLimited', info => {
  lastDiscordError = `REST 429 (${info.route}, retryAfter=${info.retryAfter}ms, global=${info.global})`;
  console.warn(`⏳ [Discord REST RateLimit] ${lastDiscordError}`);
});

client.rest.on('response', (req, res) => {
  if (res && res.status >= 400) {
    const retryAfter = res.headers?.get?.('retry-after');
    const cfRay = res.headers?.get?.('cf-ray');
    lastDiscordError = `REST HTTP ${res.status} on ${req.method} ${req.path}${retryAfter ? ` (Retry-After: ${retryAfter}s)` : ''}${cfRay ? ` [cf-ray: ${cfRay}]` : ''}`;
    console.warn(`⚠️ [Discord REST Error] ${lastDiscordError}`);
  }
});

client.rest.on('restDebug', info => {
  if (/429|rate.?limit|retry|timeout|error|waiting/i.test(info) && !/token/i.test(info)) {
    console.warn(`[Discord REST Debug] ${info}`);
  }
});

client.on('debug', info => {
  if (/Provided token:/i.test(info)) return;
  console.log(`[DISCORD DEBUG] ${info}`);
});

// ─── BOT SẴN SÀNG HOẠT ĐỘNG ────────────────────────────────────
client.once('clientReady', () => {
  lastDiscordError = null;
  console.log(`✅ CAV Catty (${client.user.tag}) đã đăng nhập và sẵn sàng!`);

  client.user.setPresence({
    activities: [{ name: 'CAV Catty • /voiceleaderboard', type: ActivityType.Watching }],
    status: 'online'
  });

  // Quét ai đang ở sẵn trong Voice và nạp vào bộ đếm realtime
  scanActiveVoices(client);

  // Kích hoạt đồng bộ Voice lên PostgreSQL
  startVoiceSyncLoop();

  // Đăng ký cronjob tổng kết cuối tháng
  registerCronJobs(client);
});

// ─── GRACEFUL SHUTDOWN (KHÔNG MẤT ĐIỂM VOICE KHI RESTART) ─────
async function gracefulShutdown(signal) {
  console.log(`\n🛑 Nhận tín hiệu ${signal}, đang lưu nốt điểm Voice trước khi tắt...`);
  try {
    await flushActiveVoiceSessions();
    await closeDB();
  } catch (err) {
    console.error('[Shutdown Flush Error]:', err);
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// ─── BOOTSTRAP ────────────────────────────────────────────────
const LOGIN_TIMEOUT_MS = 180 * 1000;

async function probeDiscordGatewayHttp(token) {
  try {
    const res = await fetch('https://discord.com/api/v10/gateway/bot', {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(10_000)
    });
    const retryAfter = res.headers.get('retry-after');
    const cfRay = res.headers.get('cf-ray');
    if (!res.ok) {
      lastDiscordError = `Gateway HTTP ${res.status}${retryAfter ? ` (Retry-After: ${retryAfter}s)` : ''}${cfRay ? ` [cf-ray: ${cfRay}]` : ''}`;
      console.error(`❌ [Discord Probe] ${lastDiscordError}`);
    } else {
      const data = await res.json().catch(() => ({}));
      console.log(`✅ [Discord Probe] HTTP 200 OK (remaining sessions: ${data?.session_start_limit?.remaining ?? '?'})`);
    }
  } catch (err) {
    lastDiscordError = `Gateway probe failed: ${err.message}`;
    console.error(`❌ [Discord Probe] ${lastDiscordError}`);
  }
}

async function bootstrap() {
  await connectDB();
  startWebServer(client, () => lastDiscordError);

  await probeDiscordGatewayHttp(process.env.DISCORD_TOKEN);

  console.log('🔐 Đang đăng nhập Discord Gateway...');
  const loginWatchdog = setTimeout(() => {
    if (!client.isReady()) {
      console.error(`❌ [GATEWAY WATCHDOG] Quá ${LOGIN_TIMEOUT_MS / 1000}s chưa READY.`);
      console.error('[GATEWAY WATCHDOG] Bot vẫn được giữ lại để chẩn đoán.');
      console.error('[GATEWAY WATCHDOG] Last error:', lastDiscordError);
    }
  }, LOGIN_TIMEOUT_MS);
  loginWatchdog.unref();

  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (error) {
    console.error('❌ [GATEWAY LOGIN ERROR]', error);
    lastDiscordError = error.message;
    throw error;
  } finally {
    if (client.isReady()) {
      clearTimeout(loginWatchdog);
    }
  }
}

bootstrap().catch(err => {
  console.error('❌ Khởi động bot thất bại:', err);
});
