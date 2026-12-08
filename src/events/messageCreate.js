const { IGNORED_TEXT_CHANNEL_IDS } = require('../config/competition');
const { defaultChatAntiSpam } = require('../utils/antiSpam');
const { recordValidChatMessage } = require('../utils/guildStateService');
const { hasExcludedRole, resolveGuildMember } = require('../utils/roleHelper');
const { defaultEventQueue } = require('../utils/eventQueue');

module.exports = {
  name: 'messageCreate',

  async execute(message) {
    // Bỏ qua bot, webhook, DM, system message và kênh không tính điểm (kể cả thread bên trong)
    if (!message.guild) return;
    if (message.author.bot || message.webhookId || message.system) return;
    if (
      IGNORED_TEXT_CHANNEL_IDS.has(message.channelId) ||
      (message.channel?.parentId && IGNORED_TEXT_CHANNEL_IDS.has(message.channel.parentId))
    ) {
      return;
    }

    const laneKey = `${message.guild.id}:${message.author.id}`;
    const dedupeKey = message.id ? `msg:${message.id}` : null;

    await defaultEventQueue.enqueue(
      laneKey,
      async () => {
        // Thành viên có role "No Racing" không tính điểm đua
        const member = message.member || await resolveGuildMember(message.guild, message.author.id);
        if (hasExcludedRole(member)) {
          return;
        }

        // Anti-spam: tối đa 4 tin nhắn hợp lệ trong cửa sổ 10s
        const check = defaultChatAntiSpam.checkAndRecord(message.guild.id, message.author.id);
        if (!check.allowed) {
          return;
        }

        try {
          await recordValidChatMessage({
            guildId: message.guild.id,
            userId: message.author.id,
            username: message.author.username
          });
        } catch (err) {
          if (err.code !== 11000) {
            console.error('[messageCreate] Lỗi DB:', err.message);
          }
        }
      },
      { dedupeKey }
    );
  }
};
