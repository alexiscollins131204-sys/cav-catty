require('dotenv').config();
const { Client, GatewayIntentBits, Collection, ActivityType } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { connectDB, closeDB } = require('./utils/connectDB');
const startWebServer = require('./utils/webServer');
const registerCronJobs = require('./utils/cronJobs');
const { hasHigherRoleThanBot } = require('./utils/roleHelper');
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

  // /rules cho phép mọi thành viên xem thể lệ (có cooldown 15s nếu role thấp hơn bot để chống spam);
  // các lệnh check/admin (/voiceleaderboard, /textleaderboard, /competition) bắt buộc role cao hơn bot.
  const roleGuard = await hasHigherRoleThanBot(interaction);
  if (!roleGuard.allowed) {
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
      const botRoleLabel = roleGuard.botRoleName ? `**@${roleGuard.botRoleName}**` : '**BOT**';
      const message = roleGuard.reason === 'dm'
        ? '❌ Lệnh này chỉ sử dụng được trong server Discord.'
        : `🚫 Chỉ role có quyền cao hơn role ${botRoleLabel} của bot mới được gọi lệnh check để tránh spam!`;
      await interaction.reply({ content: message, ephemeral: true });
      return;
    }
  }

  try {
    await command.execute(interaction);
  } catch (error) {
    console.error(`[Lỗi thực thi lệnh ${interaction.commandName}]:`, error);
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp({ content: '❌ Đã có lỗi xảy ra khi xử lý lệnh này!', ephemeral: true });
    } else {
      await interaction.reply({ content: '❌ Đã có lỗi xảy ra khi xử lý lệnh này!', ephemeral: true });
    }
  }
});

// ─── BOT SẴN SÀNG HOẠT ĐỘNG ────────────────────────────────────
client.once('ready', () => {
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

async function bootstrap() {
  await connectDB();
  startWebServer();
  await client.login(process.env.DISCORD_TOKEN);
}

bootstrap().catch(err => {
  console.error('❌ Khởi động bot thất bại:', err);
  process.exit(1);
});
