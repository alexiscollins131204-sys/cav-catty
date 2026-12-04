const { SlashCommandBuilder, AttachmentBuilder } = require('discord.js');
const { getDailyGuildAggregates } = require('../../db/statsRepo');
const { getMonthNumberFromKey } = require('../../utils/dateHelper');
const { getCompetitionStandings } = require('../../utils/monthlyManager');
const { getLiveUnsavedVoiceMap } = require('../../utils/voiceTracker');
const { resolveGuildMember, filterExcludedRoleEntries } = require('../../utils/roleHelper');
const {
  renderLeaderboardCard,
  formatCompactHoursMinutes,
  buildCardRows
} = require('../../utils/leaderboardImage');

function formatVoiceLeaderboardCell(entry) {
  const totalSeconds = Math.max(0, Number(entry.voiceDuration || 0));
  const camSeconds = Math.min(totalSeconds, Math.max(0, Number(entry.voiceCamDuration || 0)));
  const normalSeconds = Math.max(0, totalSeconds - camSeconds);

  return {
    valueText: `Tổng: ${formatCompactHoursMinutes(totalSeconds)}`,
    subValueText: `Không cam: ${formatCompactHoursMinutes(normalSeconds)} • On cam: ${formatCompactHoursMinutes(camSeconds)}`
  };
}

module.exports = {
  formatVoiceLeaderboardCell,
  data: new SlashCommandBuilder()
    .setName('voiceleaderboard')
    .setDescription('Xem bảng xếp hạng Voice Active Top 10 (dạng ảnh).')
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
    let subtitle = 'Top 10 thành viên đàm thoại siêng năng nhất';

    if (timeframe === 'month') {
      const { state, standings } = await getCompetitionStandings(interaction.guild.id, {
        includeLiveVoice: true,
        client: interaction.client,
        forceRoleRefresh: true
      });
      const monthNum = getMonthNumberFromKey(state.activeMonth);
      subtitle = `Top 10 thành viên đàm thoại siêng năng nhất • Tháng ${monthNum}`;
      topEntries = standings.voiceBoard.slice(0, 10);
    } else {
      const rows = await getDailyGuildAggregates(interaction.guild.id, timeframe);
      const mergedMap = new Map();

      for (const r of rows) {
        mergedMap.set(r.userId, {
          userId: r.userId,
          voiceDuration: r.totalVoice,
          voiceCamDuration: r.totalCam
        });
      }

      const liveMap = getLiveUnsavedVoiceMap(interaction.guild.id);
      for (const [userId, live] of liveMap.entries()) {
        const existing = mergedMap.get(userId);
        if (existing) {
          existing.voiceDuration += live.voiceSeconds;
          existing.voiceCamDuration += live.camSeconds;
        } else {
          mergedMap.set(userId, {
            userId,
            voiceDuration: live.voiceSeconds,
            voiceCamDuration: live.camSeconds
          });
        }
      }

      const filtered = await filterExcludedRoleEntries(
        interaction.guild,
        Array.from(mergedMap.values()),
        { forceRefresh: true }
      );

      topEntries = filtered
        .map(u => {
          const effectiveSecs = u.voiceDuration + u.voiceCamDuration;
          return {
            ...u,
            effectiveVoiceSeconds: effectiveSecs,
            voicePoints: Math.floor(effectiveSecs / 60)
          };
        })
        .filter(u => u.voiceDuration > 0 || u.voicePoints > 0)
        .sort((a, b) => b.voicePoints - a.voicePoints || b.effectiveVoiceSeconds - a.effectiveVoiceSeconds)
        .slice(0, 10);

      const labels = {
        today: 'Hôm nay',
        week: '7 ngày qua',
        year: 'Năm nay',
        all: 'Toàn thời gian'
      };
      subtitle = `Top 10 thành viên đàm thoại siêng năng nhất • ${labels[timeframe] || timeframe}`;
    }

    const rows = await buildCardRows(
      interaction,
      topEntries,
      formatVoiceLeaderboardCell,
      resolveGuildMember
    );

    const pngBuffer = await renderLeaderboardCard({
      title: 'BẢNG XẾP HẠNG VOICE ACTIVE',
      subtitle,
      valueColor: '#5b7bf9',
      rows
    });

    const attachment = new AttachmentBuilder(pngBuffer, { name: 'voice-leaderboard.png' });
    await interaction.editReply({ files: [attachment] });
  }
};
