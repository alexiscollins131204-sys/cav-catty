const { query } = require('../utils/connectDB');
const { getTimeframeFilter } = require('../utils/dateHelper');

function mapGuildState(row) {
  if (!row) return null;
  return {
    guildId: row.guild_id,
    activeMonth: row.active_month,
    activeCycleId: row.active_cycle_id,
    lastAnnouncedMonth: row.last_announced_month,
    announceChannelId: row.announce_channel_id || ''
  };
}

async function findGuildState(guildId) {
  const res = await query(
    `SELECT guild_id, active_month, active_cycle_id, last_announced_month, announce_channel_id
     FROM guild_state
     WHERE guild_id = $1`,
    [guildId]
  );
  return mapGuildState(res.rows[0]);
}

async function createGuildStateIfMissing({ guildId, activeMonth, activeCycleId, announceChannelId }) {
  const inserted = await query(
    `INSERT INTO guild_state (guild_id, active_month, active_cycle_id, announce_channel_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id) DO NOTHING
     RETURNING guild_id, active_month, active_cycle_id, last_announced_month, announce_channel_id`,
    [guildId, activeMonth, activeCycleId, announceChannelId || '']
  );
  if (inserted.rows[0]) {
    return { created: true, state: mapGuildState(inserted.rows[0]) };
  }
  const existing = await findGuildState(guildId);
  return { created: false, state: existing };
}

async function upsertGuildState(guildId, fields) {
  const res = await query(
    `UPDATE guild_state
     SET active_month = COALESCE($2, active_month),
         active_cycle_id = COALESCE($3, active_cycle_id),
         last_announced_month = CASE WHEN $4::boolean THEN $5 ELSE last_announced_month END,
         announce_channel_id = COALESCE($6, announce_channel_id),
         updated_at = NOW()
     WHERE guild_id = $1
     RETURNING guild_id, active_month, active_cycle_id, last_announced_month, announce_channel_id`,
    [
      guildId,
      fields.activeMonth ?? null,
      fields.activeCycleId ?? null,
      Object.prototype.hasOwnProperty.call(fields, 'lastAnnouncedMonth'),
      fields.lastAnnouncedMonth ?? null,
      fields.announceChannelId ?? null
    ]
  );
  return mapGuildState(res.rows[0]);
}

async function countCompetitionStatsForCycle(guildId, cycleId) {
  const res = await query(
    `SELECT COUNT(*)::int AS total
     FROM competition_stats
     WHERE guild_id = $1 AND cycle_id = $2`,
    [guildId, cycleId]
  );
  return res.rows[0]?.total || 0;
}

async function backfillDailyMonthToCycle(guildId, monthKey, cycleId) {
  const res = await query(
    `INSERT INTO competition_stats (user_id, guild_id, cycle_id, username, message_count, voice_duration, voice_cam_duration)
     SELECT
       user_id,
       guild_id,
       $3 AS cycle_id,
       MAX(username) AS username,
       SUM(message_count)::int AS message_count,
       SUM(voice_duration)::int AS voice_duration,
       SUM(voice_cam_duration)::int AS voice_cam_duration
     FROM daily_stats
     WHERE guild_id = $1 AND stat_date LIKE $2
     GROUP BY user_id, guild_id
     ON CONFLICT (user_id, guild_id, cycle_id) DO NOTHING`,
    [guildId, `${monthKey}%`, cycleId]
  );
  return res.rowCount || 0;
}

async function incrementChatMessage({ guildId, userId, username, dateStr, cycleId }) {
  await Promise.all([
    query(
      `INSERT INTO daily_stats (user_id, guild_id, username, stat_date, message_count)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (user_id, guild_id, stat_date)
       DO UPDATE SET
         message_count = daily_stats.message_count + 1,
         username = EXCLUDED.username`,
      [userId, guildId, username, dateStr]
    ),
    query(
      `INSERT INTO competition_stats (user_id, guild_id, cycle_id, username, message_count)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (user_id, guild_id, cycle_id)
       DO UPDATE SET
         message_count = competition_stats.message_count + 1,
         username = EXCLUDED.username`,
      [userId, guildId, cycleId, username]
    )
  ]);
}

async function incrementVoiceBatch(entries, dateStr) {
  if (!entries || entries.length === 0) return;

  const userIds = [];
  const guildIds = [];
  const cycleIds = [];
  const usernames = [];
  const voiceSecs = [];
  const camSecs = [];

  for (const item of entries) {
    userIds.push(item.userId);
    guildIds.push(item.guildId);
    cycleIds.push(item.cycleId);
    usernames.push(item.username || 'Unknown');
    voiceSecs.push(item.voiceSeconds);
    camSecs.push(item.camSeconds);
  }

  await Promise.all([
    query(
      `INSERT INTO daily_stats (user_id, guild_id, username, stat_date, voice_duration, voice_cam_duration)
       SELECT u, g, MAX(n), $4, SUM(v)::int, SUM(c)::int
       FROM UNNEST($1::text[], $2::text[], $3::text[], $5::int[], $6::int[]) AS t(u, g, n, v, c)
       GROUP BY u, g
       ON CONFLICT (user_id, guild_id, stat_date)
       DO UPDATE SET
         voice_duration = daily_stats.voice_duration + EXCLUDED.voice_duration,
         voice_cam_duration = daily_stats.voice_cam_duration + EXCLUDED.voice_cam_duration,
         username = EXCLUDED.username`,
      [userIds, guildIds, usernames, dateStr, voiceSecs, camSecs]
    ),
    query(
      `INSERT INTO competition_stats (user_id, guild_id, cycle_id, username, voice_duration, voice_cam_duration)
       SELECT u, g, cy, MAX(n), SUM(v)::int, SUM(c)::int
       FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::int[], $6::int[]) AS t(u, g, cy, n, v, c)
       GROUP BY u, g, cy
       ON CONFLICT (user_id, guild_id, cycle_id)
       DO UPDATE SET
         voice_duration = competition_stats.voice_duration + EXCLUDED.voice_duration,
         voice_cam_duration = competition_stats.voice_cam_duration + EXCLUDED.voice_cam_duration,
         username = EXCLUDED.username`,
      [userIds, guildIds, cycleIds, usernames, voiceSecs, camSecs]
    )
  ]);
}

async function getCompetitionStatsByCycle(guildId, cycleId) {
  const res = await query(
    `SELECT user_id, username, message_count, voice_duration, voice_cam_duration
     FROM competition_stats
     WHERE guild_id = $1 AND cycle_id = $2`,
    [guildId, cycleId]
  );

  return res.rows.map(row => ({
    userId: row.user_id,
    username: row.username || 'Unknown',
    messageCount: Number(row.message_count || 0),
    voiceDuration: Number(row.voice_duration || 0),
    voiceCamDuration: Number(row.voice_cam_duration || 0)
  }));
}

function buildDailyTimeframeWhere(timeframe, startParamIndex) {
  const filter = getTimeframeFilter(timeframe);
  if (filter.type === 'exact') {
    return { clause: `stat_date = $${startParamIndex}`, params: [filter.value] };
  }
  if (filter.type === 'in') {
    return { clause: `stat_date = ANY($${startParamIndex}::text[])`, params: [filter.values] };
  }
  if (filter.type === 'prefix') {
    return { clause: `stat_date LIKE $${startParamIndex}`, params: [`${filter.prefix}%`] };
  }
  return { clause: 'TRUE', params: [] };
}

async function getDailyUserAggregate(guildId, userId, timeframe) {
  const tf = buildDailyTimeframeWhere(timeframe, 3);
  const res = await query(
    `SELECT
       COALESCE(SUM(message_count), 0)::int AS total_messages,
       COALESCE(SUM(voice_duration), 0)::int AS total_voice,
       COALESCE(SUM(voice_cam_duration), 0)::int AS total_cam
     FROM daily_stats
     WHERE guild_id = $1 AND user_id = $2 AND ${tf.clause}`,
    [guildId, userId, ...tf.params]
  );
  const row = res.rows[0];
  return {
    totalMessages: Number(row?.total_messages || 0),
    totalVoice: Number(row?.total_voice || 0),
    totalCam: Number(row?.total_cam || 0)
  };
}

async function getDailyGuildAggregates(guildId, timeframe) {
  const tf = buildDailyTimeframeWhere(timeframe, 2);
  const res = await query(
    `SELECT
       user_id,
       COALESCE(SUM(message_count), 0)::int AS total_messages,
       COALESCE(SUM(voice_duration), 0)::int AS total_voice,
       COALESCE(SUM(voice_cam_duration), 0)::int AS total_cam
     FROM daily_stats
     WHERE guild_id = $1 AND ${tf.clause}
     GROUP BY user_id`,
    [guildId, ...tf.params]
  );

  return res.rows.map(row => ({
    userId: row.user_id,
    totalMessages: Number(row.total_messages || 0),
    totalVoice: Number(row.total_voice || 0),
    totalCam: Number(row.total_cam || 0)
  }));
}

async function saveMonthlyResult({
  guildId,
  cycleId,
  monthKey,
  topVoice,
  topChat,
  topFinal,
  announcementText
}) {
  await query(
    `INSERT INTO monthly_results (
       guild_id, cycle_id, month_key, announced_at, top_voice, top_chat, top_final, announcement_text
     )
     VALUES ($1, $2, $3, NOW(), $4::jsonb, $5::jsonb, $6::jsonb, $7)
     ON CONFLICT (guild_id, cycle_id)
     DO UPDATE SET
       month_key = EXCLUDED.month_key,
       announced_at = NOW(),
       top_voice = EXCLUDED.top_voice,
       top_chat = EXCLUDED.top_chat,
       top_final = EXCLUDED.top_final,
       announcement_text = EXCLUDED.announcement_text`,
    [
      guildId,
      cycleId,
      monthKey,
      JSON.stringify(topVoice || []),
      JSON.stringify(topChat || []),
      JSON.stringify(topFinal || []),
      announcementText || ''
    ]
  );
}

async function getRecentMonthlyResults(guildId, limit = 5) {
  const res = await query(
    `SELECT guild_id, cycle_id, month_key, announced_at, top_voice, top_chat, top_final, announcement_text
     FROM monthly_results
     WHERE guild_id = $1
     ORDER BY announced_at DESC
     LIMIT $2`,
    [guildId, limit]
  );

  return res.rows.map(row => ({
    guildId: row.guild_id,
    cycleId: row.cycle_id,
    monthKey: row.month_key,
    announcedAt: row.announced_at,
    topVoice: row.top_voice || [],
    topChat: row.top_chat || [],
    topFinal: row.top_final || [],
    announcementText: row.announcement_text || ''
  }));
}

module.exports = {
  findGuildState,
  createGuildStateIfMissing,
  upsertGuildState,
  countCompetitionStatsForCycle,
  backfillDailyMonthToCycle,
  incrementChatMessage,
  incrementVoiceBatch,
  getCompetitionStatsByCycle,
  buildDailyTimeframeWhere,
  getDailyUserAggregate,
  getDailyGuildAggregates,
  saveMonthlyResult,
  getRecentMonthlyResults
};
