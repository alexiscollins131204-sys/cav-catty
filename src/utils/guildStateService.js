const {
  findGuildState,
  createGuildStateIfMissing,
  upsertGuildState,
  countCompetitionStatsForCycle,
  backfillDailyMonthToCycle,
  incrementChatMessage,
  incrementVoiceBatch
} = require('../db/statsRepo');
const { getCurrentMonthKeyVN, getTodayVN } = require('./dateHelper');
const { ANNOUNCE_CHANNEL_ID } = require('../config/competition');

// Cache per guild to avoid redundant DB lookups on every chat/voice tick
const guildStateCache = new Map();

/**
 * Get or initialize guild_state row for a guild in PostgreSQL.
 */
async function getOrInitGuildState(guildId) {
  if (guildStateCache.has(guildId)) {
    return guildStateCache.get(guildId);
  }

  let state = await findGuildState(guildId);
  if (!state) {
    const monthKey = getCurrentMonthKeyVN();
    const res = await createGuildStateIfMissing({
      guildId,
      activeMonth: monthKey,
      activeCycleId: monthKey,
      announceChannelId: ANNOUNCE_CHANNEL_ID || ''
    });
    state = res.state;

    if (res.created) {
      const existingCount = await countCompetitionStatsForCycle(guildId, state.activeCycleId);
      if (existingCount === 0) {
        const imported = await backfillDailyMonthToCycle(guildId, monthKey, state.activeCycleId);
        if (imported > 0) {
          console.log(`📦 [Migration] Đã đồng bộ ${imported} user từ daily_stats tháng ${monthKey} cho guild ${guildId}.`);
        }
      }
    }
  }

  guildStateCache.set(guildId, state);
  return state;
}

/**
 * Refresh cached GuildState from PostgreSQL.
 */
async function refreshGuildStateCache(guildId) {
  guildStateCache.delete(guildId);
  return getOrInitGuildState(guildId);
}

/**
 * Increment chat message count (+1) for both daily_stats and competition_stats.
 */
async function recordValidChatMessage({ guildId, userId, username }) {
  const today = getTodayVN();
  const state = await getOrInitGuildState(guildId);

  await incrementChatMessage({
    guildId,
    userId,
    username,
    dateStr: today,
    cycleId: state.activeCycleId
  });
}

/**
 * Batch increment voice durations into both daily_stats and competition_stats.
 * @param {Array<{ guildId: string, userId: string, username: string, voiceSeconds: number, camSeconds: number }>} entries
 */
async function recordVoiceBatch(entries) {
  if (!entries || entries.length === 0) return;

  const today = getTodayVN();
  const enriched = [];

  for (const item of entries) {
    if (item.voiceSeconds <= 0 && item.camSeconds <= 0) continue;
    const state = await getOrInitGuildState(item.guildId);
    enriched.push({
      ...item,
      cycleId: state.activeCycleId
    });
  }

  if (enriched.length > 0) {
    await incrementVoiceBatch(enriched, today);
  }
}

/**
 * Update guild_state in PostgreSQL and refresh cache.
 */
async function updateGuildState(guildId, updateFields) {
  await getOrInitGuildState(guildId);
  const updated = await upsertGuildState(guildId, updateFields);
  guildStateCache.set(guildId, updated);
  return updated;
}

module.exports = {
  getOrInitGuildState,
  refreshGuildStateCache,
  recordValidChatMessage,
  recordVoiceBatch,
  updateGuildState
};
