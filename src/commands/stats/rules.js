const { SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const { PRIZES, EXCLUDED_ROLE_IDS } = require('../../config/competition');

module.exports = {
  data: new SlashCommandBuilder()
    .setName('rules')
    .setDescription('Xem thể lệ cuộc thi tương tác hàng tháng CAV Catty.'),

  async execute(interaction) {
    const excludedText = EXCLUDED_ROLE_IDS.size > 0
      ? Array.from(EXCLUDED_ROLE_IDS).map(id => `<@&${id}>`).join(', ')
      : '_Không có_';

    const embed = new EmbedBuilder()
      .setColor(0xff99cc)
      .setTitle('📣 THỂ LỆ CUỘC THI TƯƠNG TÁC HÀNG THÁNG — CAV CATTY')
      .addFields(
        {
          name: '💬 Hạng mục Chat (Tất cả các kênh)',
          value: [
            '• **1 tin nhắn hợp lệ = 1 điểm Chat** ở **mọi kênh text**.',
            '• Chống spam: tối đa **4 tin nhắn trong 10 giây** (tin vượt ngưỡng không cộng điểm).'
          ].join('\n'),
          inline: false
        },
        {
          name: '🎙️ Hạng mục Voice (Tất cả các kênh)',
          value: [
            '• **1 phút** ngồi trong room (**không tắt mic, không tắt loa**) = **1 điểm Voice**.',
            '• **Bật camera** trong room (vẫn mở mic & loa) = **x2 điểm Voice** (2 điểm/phút).',
            '• Kênh AFK hoặc khi đang tắt mic/loa sẽ tự động tạm dừng tính điểm.'
          ].join('\n'),
          inline: false
        },
        {
          name: '🏆 Điểm Final (Tổng kết cuối tháng)',
          value: [
            '• **Hạng mục Chat:** 🥇 Top 1: **5 điểm** | 🥈 Top 2: **3 điểm** | 🥉 Top 3: **1 điểm**',
            '• **Hạng mục Voice:** 🥇 Top 1: **5 điểm** | 🥈 Top 2: **3 điểm** | 🥉 Top 3: **1 điểm**',
            '• **Top Final** xếp hạng theo tổng điểm Final (Chat + Voice).'
          ].join('\n'),
          inline: false
        },
        {
          name: '🎁 Giải thưởng Top Final',
          value: [
            `🥇 Top 1 thành viên hoạt động nổi bật nhất tháng (**${PRIZES[0]}VNĐ**)`,
            `🥈 Top 2 thành viên hoạt động nổi bật nhất tháng (**${PRIZES[1]}VNĐ**)`,
            `🥉 Top 3 thành viên hoạt động nổi bật nhất tháng (**${PRIZES[2]}VNĐ**)`
          ].join('\n'),
          inline: false
        },
        {
          name: '🚫 Role miễn đua & Lệnh kiểm tra',
          value: [
            `• Thành viên có role ${excludedText} (**No Racing**) sẽ tạm đóng băng và ẩn điểm về **0** (gỡ role ra sẽ khôi phục lại điểm cũ).`,
            '• Chỉ role **cao hơn role của bot** mới dùng được `/voiceleaderboard`, `/textleaderboard`, `/checkuser` để tránh spam.'
          ].join('\n'),
          inline: false
        },
        {
          name: '📅 Chốt bảng & Reset tự động',
          value: '• Tự động thông báo kết quả vào **23:59 ngày cuối cùng của tháng** (ngày 28/29, 30 hoặc 31 tùy tháng) và tự động **reset toàn bộ điểm về 0** cho tháng mới.',
          inline: false
        }
      )
      .setFooter({ text: 'CAV Catty • Cuộc thi tương tác hàng tháng' });

    await interaction.reply({ embeds: [embed] });
  }
};
