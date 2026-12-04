const { SlashCommandBuilder, AttachmentBuilder } = require('discord.js');
const { getDailyGuildAggregates } = require('../../db/statsRepo');
const { getMonthNumberFromKey } = require('../../utils/dateHelper');
const { getCompetitionStandings } = require('../../utils/monthlyManager');
const { resolveGuildMember, filterExcludedRoleEntries } = require('../../utils/roleHelper');
const { renderLeaderboardCard, buildCardRows } = require('../../utils/leaderboardImage');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('textleaderboard')
    .setDescription('Xem bảng xếp hạng Chiến Thần Cày Chat Top 10 (dạng ảnh).')
    .addStringOption(option =>
      option
        .setName('time')
        .setDescription('Khoảng thời gian xếp hạng (mặc định: Tháng này)')
        .setRequired(false)
        .addChoices(
          { name: '📆 Tháng này (Cuộc đua hiện tại)', value: 'month' },
          { name: '📅 Hôm nay', value: 'today' },
          { name: '🗓️ 7 ngày qua', value: 'week' },
          { name: '🌟 Năm nay', value: 'year' },
          { name: '🔥 Toàn thời gian', value: 'all' }
        )
    ),

  async execute(interaction) {
    await interaction.deferReply();

    const timeframe = interaction.options.getString('time') ?? 'month';
    let topEntries = [];
    let subtitle = 'Top 10 thành viên tương tác tích cực nhất';

    if (timeframe === 'month') {
      const { state, standings } = await getCompetitionStandings(interaction.guild.id, {
        includeLiveVoice: true,
        client: interaction.client,
        forceRoleRefresh: true
      });
      const monthNum = getMonthNumberFromKey(state.activeMonth);
      subtitle = `Top 10 thành viên tương tác tích cực nhất • Tháng ${monthNum}`;
      topEntries = standings.chatBoard.slice(0, 10);
    } else {
      const rows = await getDailyGuildAggregates(interaction.guild.id, timeframe);
      const filtered = await filterExcludedRoleEntries(interaction.guild, rows, {
        forceRefresh: true
      });

      topEntries = filtered
        .map(u => ({
          userId: u.userId,
          chatPoints: u.totalMessages
        }))
        .filter(u => u.chatPoints > 0)
        .sort((a, b) => b.chatPoints - a.chatPoints)
        .slice(0, 10);

      const labels = {
        today: 'Hôm nay',
        week: '7 ngày qua',
        year: 'Năm nay',
        all: 'Toàn thời gian'
      };
      subtitle = `Top 10 thành viên tương tác tích cực nhất • ${labels[timeframe] || timeframe}`;
    }

    const rows = await buildCardRows(
      interaction,
      topEntries,
      entry => `${entry.chatPoints} tin`,
      resolveGuildMember
    );

    const pngBuffer = await renderLeaderboardCard({
      title: 'CHIẾN THẦN CÀY CHAT',
      subtitle,
      valueColor: '#2dd488',
      rows
    });

    const attachment = new AttachmentBuilder(pngBuffer, { name: 'text-leaderboard.png' });
    await interaction.editReply({ files: [attachment] });
  }
};
