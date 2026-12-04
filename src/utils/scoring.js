const { FINAL_RACE_POINTS, PRIZES } = require('../config/competition');
const { getNextMonthNumber } = require('./dateHelper');

/**
 * Compute competition scores and standings from raw user stats.
 *
 * Rules:
 * - Chat: 1 valid message = 1 chat point
 * - Voice: 1 minute (60s) unmuted + undeafened = 1 voice point; camera ON = x2
 *   (voiceCamDuration is a subset of voiceDuration, so effective seconds = voiceDuration + voiceCamDuration)
 * - Voice Race: Top 1 = 5đ final, Top 2 = 3đ final, Top 3 = 1đ final
 * - Chat Race: Top 1 = 5đ final, Top 2 = 3đ final, Top 3 = 1đ final
 * - Top Final: sorted by (chatFinalPoints + voiceFinalPoints) descending
 *
 * @param {Array<{
 *   userId: string,
 *   username?: string,
 *   messageCount?: number,
 *   voiceDuration?: number,
 *   voiceCamDuration?: number
 * }>} entries
 */
function calculateCompetitionStandings(entries) {
  const users = entries.map(item => {
    const messageCount = Math.max(0, Number(item.messageCount || 0));
    const voiceDuration = Math.max(0, Number(item.voiceDuration || 0));
    const voiceCamDuration = Math.max(0, Number(item.voiceCamDuration || 0));
    const effectiveVoiceSeconds = voiceDuration + voiceCamDuration;
    const voicePoints = Math.floor(effectiveVoiceSeconds / 60);
    const chatPoints = messageCount;

    return {
      userId: item.userId,
      username: item.username || 'Unknown',
      messageCount,
      voiceDuration,
      voiceCamDuration,
      effectiveVoiceSeconds,
      chatPoints,
      voicePoints,
      chatFinalPoints: 0,
      voiceFinalPoints: 0,
      totalFinal: 0
    };
  });

  const voiceBoard = users
    .filter(u => u.voicePoints > 0)
    .sort((a, b) =>
      b.voicePoints - a.voicePoints ||
      b.effectiveVoiceSeconds - a.effectiveVoiceSeconds ||
      b.chatPoints - a.chatPoints ||
      a.userId.localeCompare(b.userId)
    );

  const chatBoard = users
    .filter(u => u.chatPoints > 0)
    .sort((a, b) =>
      b.chatPoints - a.chatPoints ||
      b.voicePoints - a.voicePoints ||
      b.effectiveVoiceSeconds - a.effectiveVoiceSeconds ||
      a.userId.localeCompare(b.userId)
    );

  const topVoice = voiceBoard.slice(0, FINAL_RACE_POINTS.length);
  topVoice.forEach((user, idx) => {
    user.voiceFinalPoints = FINAL_RACE_POINTS[idx];
  });

  const topChat = chatBoard.slice(0, FINAL_RACE_POINTS.length);
  topChat.forEach((user, idx) => {
    user.chatFinalPoints = FINAL_RACE_POINTS[idx];
  });

  for (const user of users) {
    user.totalFinal = user.chatFinalPoints + user.voiceFinalPoints;
  }

  const finalBoard = users
    .filter(u => u.totalFinal > 0)
    .sort((a, b) =>
      b.totalFinal - a.totalFinal ||
      (b.chatPoints + b.voicePoints) - (a.chatPoints + a.voicePoints) ||
      b.voicePoints - a.voicePoints ||
      b.chatPoints - a.chatPoints ||
      a.userId.localeCompare(b.userId)
    );

  const topFinal = finalBoard.slice(0, 3);

  return {
    users,
    voiceBoard,
    chatBoard,
    finalBoard,
    topVoice,
    topChat,
    topFinal
  };
}

/**
 * Format the score breakdown for a Top Final winner matching the announcement format.
 * Examples:
 * - "Với 8đ (5đ text và 3đ voice)"
 * - "Với 5đ Voice"
 * - "Với 5đ Text"
 */
function formatWinnerScore(winner) {
  if (winner.chatFinalPoints > 0 && winner.voiceFinalPoints > 0) {
    return `Với ${winner.totalFinal}đ (${winner.chatFinalPoints}đ text và ${winner.voiceFinalPoints}đ voice)`;
  }
  if (winner.voiceFinalPoints > 0) {
    return `Với ${winner.totalFinal}đ Voice`;
  }
  return `Với ${winner.totalFinal}đ Text`;
}

/**
 * Build the exact monthly announcement message shown in the reference image.
 *
 * @param {object} params
 * @param {number} params.monthNumber 1-12
 * @param {number} [params.nextMonthNumber] 1-12
 * @param {Array} params.topFinal
 * @param {Array<string>} [params.prizes]
 */
function buildMonthlyAnnouncement({
  monthNumber,
  nextMonthNumber = getNextMonthNumber(monthNumber),
  topFinal = [],
  prizes = PRIZES
}) {
  const medals = ['🥇', '🥈', '🥉'];
  const rankingLines = topFinal.slice(0, 3).map((winner, index) => {
    const medal = medals[index];
    const prize = prizes[index] ?? '';
    const prizeSuffix = prize ? `: ${prize}` : '';
    return `${medal} **TOP ${index + 1}:** <@${winner.userId}> ${formatWinnerScore(winner)}${prizeSuffix}`;
  });

  if (rankingLines.length === 0) {
    rankingLines.push('_Chưa có thành viên nào ghi điểm trong tháng này._');
  }

  return [
    `📢 **KẾT QUẢ CAV – VOTRIER LẮM MỒM THÁNG ${monthNumber}** 🎉`,
    `Tháng ${monthNumber} đã chính thức khép lại! Và đây là lúc chúng ta cùng điểm danh những gương mặt **năng nổ, hoạt ngôn và chăm chỉ góp vui nhất CAV** trong tháng vừa qua.`,
    '',
    'Sau một tháng miệt mài trò chuyện, tám chuyện xuyên ngày đêm và góp phần giữ cho server luôn rộn ràng, những cái tên xuất sắc nhất đã chính thức lộ diện! 👀',
    '',
    `🏆 **BẢNG VINH DANH THÁNG ${monthNumber}**`,
    '',
    ...rankingLines,
    '',
    '💬 Xin chúc mừng những thành viên đã xuất sắc lọt vào bảng xếp hạng tháng này! DM cho Catty mã QR để nhận thưởng nha.',
    '',
    'Cảm ơn tất cả mọi người đã luôn nhiệt tình tham gia các cuộc trò chuyện, góp mặt trong những buổi voice và cùng nhau tạo nên một cộng đồng CAV thật vui vẻ và náo nhiệt.',
    '',
    '❤️ Dù có lọt TOP hay không, mỗi người đều là một mảnh ghép tạo nên CAV. Hãy tiếp tục giữ lửa, tích cực giao lưu và biết đâu, tháng tiếp theo cái tên được xướng lên sẽ chính là bạn!',
    '',
    `**Hẹn gặp lại mọi người ở bảng xếp hạng tháng ${nextMonthNumber}!** 🔥 @everyone`
  ].join('\n');
}

module.exports = {
  calculateCompetitionStandings,
  formatWinnerScore,
  buildMonthlyAnnouncement
};
