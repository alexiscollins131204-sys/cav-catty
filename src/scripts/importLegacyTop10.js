/**
 * importLegacyTop10.js
 * Nạp điểm Top 10 Chat & Top 10 Voice từ bot cũ (Catty AI) vào chu kỳ hiện tại trên PostgreSQL.
 * Script an toàn idempotent:
 * - Cộng dồn vào điểm mới đã ghi nhận kể từ khi bot online (không làm mất điểm mới).
 * - Ghi nhận mốc `YYYY-MM-01` trong `daily_stats` để chống cộng trùng nếu lỡ chạy lại nhiều lần.
 *
 * Usage: node src/scripts/importLegacyTop10.js
 */

require('dotenv').config();
const { REST, Routes } = require('discord.js');
const { connectDB, getPool, closeDB } = require('../utils/connectDB');
const { getOrInitGuildState } = require('../utils/guildStateService');
const { formatDuration } = require('../utils/dateHelper');

const LEGACY_ENTRIES = [
  // Top 10 Chat + giao thoa Top 10 Voice
  { username: 'clarkering_1711', messageCount: 259, voiceHours: 31, voiceMinutes: 41 },
  { username: 'cattyunpretty', messageCount: 242, voiceHours: 24, voiceMinutes: 55 },
  { username: '0936086036', messageCount: 184, voiceHours: 42, voiceMinutes: 37 },
  { username: 'haetokarin', messageCount: 170, voiceHours: 54, voiceMinutes: 18 },
  { username: 'freddielam', messageCount: 98, voiceHours: 13, voiceMinutes: 37 },
  { username: 'tieu.dii', messageCount: 93, voiceHours: 0, voiceMinutes: 0 },
  { username: 'rozielbaby.', messageCount: 56, voiceHours: 35, voiceMinutes: 57 },
  { username: 'kuma6127', messageCount: 54, voiceHours: 44, voiceMinutes: 29 },
  { username: 'thientoxic', messageCount: 48, voiceHours: 0, voiceMinutes: 0 },
  { username: 'kh_nhin', messageCount: 35, voiceHours: 0, voiceMinutes: 0 },
  // Còn lại trong Top 10 Voice
  { username: 'y_yannis', messageCount: 0, voiceHours: 32, voiceMinutes: 46 },
  { username: 'k.hoa_19', messageCount: 0, voiceHours: 16, voiceMinutes: 32 },
  { username: '.thecao', messageCount: 0, voiceHours: 15, voiceMinutes: 54 }
];

function toSeconds(hours, minutes) {
  return (hours * 60 + minutes) * 60;
}

async function resolveGuildMemberByUsername(rest, guildId, targetUsername) {
  const members = await rest.get(Routes.guildMembersSearch(guildId), {
    query: new URLSearchParams({ query: targetUsername, limit: '10' })
  });

  if (!Array.isArray(members) || members.length === 0) {
    return null;
  }

  const lower = targetUsername.toLowerCase();
  const exact = members.find(m => m.user?.username?.toLowerCase() === lower);
  return exact || null;
}

async function main() {
  const token = process.env.DISCORD_TOKEN;
  const guildId = process.env.GUILD_ID;

  if (!token || !guildId) {
    console.error('❌ Thiếu DISCORD_TOKEN hoặc GUILD_ID trong .env!');
    process.exit(1);
  }

  await connectDB();
  const state = await getOrInitGuildState(guildId);
  const rest = new REST({ version: '10' }).setToken(token);

  const baselineDate = `${state.activeMonth}-01`;
  console.log(`\n📌 Guild: ${guildId} | Tháng đang đua: ${state.activeMonth} | Cycle: ${state.activeCycleId}`);
  console.log(`🔍 Đang tra cứu ${LEGACY_ENTRIES.length} thành viên trên Discord...\n`);

  const resolved = [];
  for (const item of LEGACY_ENTRIES) {
    const member = await resolveGuildMemberByUsername(rest, guildId, item.username);
    if (!member) {
      console.warn(`⚠️ Không tìm thấy username "${item.username}" trong server, bỏ qua.`);
      continue;
    }

    const voiceDuration = toSeconds(item.voiceHours, item.voiceMinutes);
    resolved.push({
      userId: member.user.id,
      username: member.user.username,
      messageCount: item.messageCount,
      voiceDuration
    });
  }

  if (resolved.length === 0) {
    console.error('❌ Không resolve được thành viên nào!');
    await closeDB();
    process.exit(1);
  }

  const client = await getPool().connect();
  let insertedCount = 0;
  let skippedCount = 0;

  try {
    await client.query('BEGIN');

    for (const entry of resolved) {
      const dailyInsert = await client.query(
        `INSERT INTO daily_stats (
           user_id, guild_id, username, stat_date, message_count, voice_duration, voice_cam_duration
         )
         VALUES ($1, $2, $3, $4, $5, $6, 0)
         ON CONFLICT (user_id, guild_id, stat_date) DO NOTHING
         RETURNING user_id`,
        [entry.userId, guildId, entry.username, baselineDate, entry.messageCount, entry.voiceDuration]
      );

      if (dailyInsert.rowCount === 0) {
        skippedCount += 1;
        console.log(`⏭️  Bỏ qua ${entry.username} (${entry.userId}) — đã nạp mốc ${baselineDate} trước đó.`);
        continue;
      }

      await client.query(
        `INSERT INTO competition_stats (
           user_id, guild_id, cycle_id, username, message_count, voice_duration, voice_cam_duration
         )
         VALUES ($1, $2, $3, $4, $5, $6, 0)
         ON CONFLICT (user_id, guild_id, cycle_id)
         DO UPDATE SET
           message_count = competition_stats.message_count + EXCLUDED.message_count,
           voice_duration = competition_stats.voice_duration + EXCLUDED.voice_duration,
           username = EXCLUDED.username`,
        [entry.userId, guildId, state.activeCycleId, entry.username, entry.messageCount, entry.voiceDuration]
      );

      insertedCount += 1;
      console.log(
        `✅ Đã cộng ${entry.username} (${entry.userId}): +${entry.messageCount} tin, +${formatDuration(entry.voiceDuration)}`
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  console.log(`\n🎉 Hoàn tất! Đã nạp mới ${insertedCount} thành viên, bỏ qua ${skippedCount} thành viên (đã nạp trước đó).`);
  await closeDB();
}

main().catch(async err => {
  console.error('❌ Lỗi khi import dữ liệu:', err);
  await closeDB();
  process.exit(1);
});
