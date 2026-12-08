const {
  getCompetitionStatsByCycle,
  saveMonthlyResult
} = require('../db/statsRepo');
const {
  ANNOUNCE_CHANNEL_ID,
  ANNOUNCE_HOUR,
  ANNOUNCE_MINUTE,
  FINAL_RACE_POINTS,
  PRIZES
} = require('../config/competition');
const {
  getNowParts,
  getCurrentMonthKeyVN,
  getNextMonthKey,
  getNextMonthNumber,
  getMonthNumberFromKey
} = require('./dateHelper');
const { calculateCompetitionStandings, buildMonthlyAnnouncement } = require('./scoring');
const { getOrInitGuildState, updateGuildState } = require('./guildStateService');
const { filterExcludedRoleEntries, takeTopNonExcluded } = require('./roleHelper');
const {
  flushActiveVoiceSessions,
  resetActiveVoiceTimers,
  getLiveUnsavedVoiceMap
} = require('./voiceTracker');

// Prevent concurrent finalization of the same guild
const finalizingGuilds = new Set();

async function loadMergedCycleEntries(guildId, includeLiveVoice = true) {
  const state = await getOrInitGuildState(guildId);
  const rows = await getCompetitionStatsByCycle(guildId, state.activeCycleId);

  const mergedMap = new Map();
  for (const row of rows) {
    mergedMap.set(row.userId, { ...row });
  }

  if (includeLiveVoice) {
    const liveMap = getLiveUnsavedVoiceMap(guildId);
    for (const [userId, live] of liveMap.entries()) {
      const existing = mergedMap.get(userId);
      if (existing) {
        existing.voiceDuration += live.voiceSeconds;
        existing.voiceCamDuration += live.camSeconds;
      } else {
        mergedMap.set(userId, {
          userId,
          username: live.username,
          messageCount: 0,
          voiceDuration: live.voiceSeconds,
          voiceCamDuration: live.camSeconds
        });
      }
    }
  }

  return { state, rawEntries: Array.from(mergedMap.values()) };
}

/**
 * Fast top-N leaderboard query for 'chat' or 'voice': sorts raw standings first and only
 * refreshes Discord member roles for top candidates until `limit` non-excluded entries are found.
 */
async function getTopLeaderboardEntries(
  guildId,
  boardType,
  { limit = 10, includeLiveVoice = true, client = null, forceRoleRefresh = true } = {}
) {
  const { state, rawEntries } = await loadMergedCycleEntries(guildId, includeLiveVoice);
  const rawStandings = calculateCompetitionStandings(rawEntries);
  const sorted = boardType === 'voice' ? rawStandings.voiceBoard : rawStandings.chatBoard;
  const guild = client?.guilds?.cache?.get(guildId) || null;
  const entries = guild
    ? await takeTopNonExcluded(guild, sorted, limit, { forceRefresh: forceRoleRefresh })
    : sorted.slice(0, limit);

  return { state, entries };
}

/**
 * Compute Top Final standings efficiently by only resolving roles for enough top Chat & Voice
 * candidates to fill FINAL_RACE_POINTS slots (typically 3-8 users instead of entire guild).
 */
async function getFinalCompetitionStandings(
  guildId,
  { includeLiveVoice = true, client = null, forceRoleRefresh = true } = {}
) {
  const { state, rawEntries } = await loadMergedCycleEntries(guildId, includeLiveVoice);
  const rawStandings = calculateCompetitionStandings(rawEntries);
  const guild = client?.guilds?.cache?.get(guildId) || null;

  if (!guild) {
    return { state, standings: rawStandings };
  }

  const slots = FINAL_RACE_POINTS.length;
  const [eligibleChat, eligibleVoice] = await Promise.all([
    takeTopNonExcluded(guild, rawStandings.chatBoard, slots, { forceRefresh: forceRoleRefresh }),
    takeTopNonExcluded(guild, rawStandings.voiceBoard, slots, { forceRefresh: forceRoleRefresh })
  ]);

  const finalistMap = new Map();
  for (const entry of eligibleChat) finalistMap.set(entry.userId, entry);
  for (const entry of eligibleVoice) finalistMap.set(entry.userId, entry);

  const standings = calculateCompetitionStandings(Array.from(finalistMap.values()));
  return { state, standings };
}

/**
 * Fetch active competition stats for a guild, optionally merging live unsaved voice seconds
 * and filtering out members who currently hold an excluded ("No Racing") role.
 */
async function getCompetitionStandings(
  guildId,
  { includeLiveVoice = true, client = null, forceRoleRefresh = false } = {}
) {
  const { state, rawEntries } = await loadMergedCycleEntries(guildId, includeLiveVoice);

  let entries = rawEntries;
  const guild = client?.guilds?.cache?.get(guildId) || null;
  if (guild) {
    entries = await filterExcludedRoleEntries(guild, entries, {
      forceRefresh: forceRoleRefresh
    });
  }

  const standings = calculateCompetitionStandings(entries);
  return { state, standings };
}

/**
 * Generate a preview announcement string for the current active month without resetting points.
 */
async function buildPreviewAnnouncement(guildId, client = null) {
  const { state, standings } = await getFinalCompetitionStandings(guildId, {
    includeLiveVoice: true,
    client,
    forceRoleRefresh: true
  });
  const monthNumber = getMonthNumberFromKey(state.activeMonth);
  const nextMonthNumber = getNextMonthNumber(monthNumber);

  const announcementText = buildMonthlyAnnouncement({
    monthNumber,
    nextMonthNumber,
    topFinal: standings.topFinal,
    prizes: PRIZES
  });

  return { state, standings, announcementText };
}

/**
 * Resolve the target announcement channel for a guild.
 */
async function resolveAnnouncementChannel(client, guildId, overrideChannelId = null) {
  const state = await getOrInitGuildState(guildId);
  const targetChannelId = overrideChannelId || state.announceChannelId || ANNOUNCE_CHANNEL_ID;
  if (!targetChannelId) return null;

  const guild = client.guilds.cache.get(guildId);
  if (!guild) return null;

  let channel = guild.channels.cache.get(targetChannelId);
  if (!channel) {
    try {
      channel = await guild.channels.fetch(targetChannelId);
    } catch {
      return null;
    }
  }

  if (!channel || !channel.isTextBased()) return null;
  return channel;
}

/**
 * Finalize the active monthly competition, post the announcement, archive results, and reset points.
 */
async function finalizeAndResetMonth(client, guildId, options = {}) {
  const { channelId = null, rollToNextMonth = true } = options;

  if (finalizingGuilds.has(guildId)) {
    return { ok: false, reason: 'already_finalizing' };
  }

  finalizingGuilds.add(guildId);
  try {
    // 1. Flush all active voice sessions so every last second counts
    await flushActiveVoiceSessions(guildId);

    const state = await getOrInitGuildState(guildId);

    // Prevent duplicate scheduled rollover for the same month
    if (rollToNextMonth && state.lastAnnouncedMonth === state.activeMonth) {
      return { ok: false, reason: 'already_announced' };
    }

    // 2. Resolve destination channel before resetting any points
    const channel = await resolveAnnouncementChannel(client, guildId, channelId);
    if (!channel) {
      return { ok: false, reason: 'missing_channel' };
    }

    // 3. Calculate final standings for the active cycle (excluding No Racing members)
    const { standings } = await getFinalCompetitionStandings(guildId, {
      includeLiveVoice: false,
      client,
      forceRoleRefresh: true
    });
    const monthNumber = getMonthNumberFromKey(state.activeMonth);
    const nextMonthNumber = getNextMonthNumber(monthNumber);

    const announcementText = buildMonthlyAnnouncement({
      monthNumber,
      nextMonthNumber,
      topFinal: standings.topFinal,
      prizes: PRIZES
    });

    // 4. Send the announcement to Discord (with @everyone + user mentions enabled)
    await channel.send({
      content: announcementText,
      allowedMentions: { parse: ['everyone', 'users'] }
    });

    // 5. Save snapshot to monthly_results
    await saveMonthlyResult({
      guildId,
      cycleId: state.activeCycleId,
      monthKey: state.activeMonth,
      topVoice: standings.topVoice,
      topChat: standings.topChat,
      topFinal: standings.topFinal,
      announcementText
    });

    // 6. Advance cycleId & activeMonth -> immediately resets all competition points to 0
    const currentCalendarMonth = getCurrentMonthKeyVN();
    let nextActiveMonth = state.activeMonth;
    let nextCycleId = state.activeCycleId;

    if (rollToNextMonth) {
      const rolledMonth = getNextMonthKey(state.activeMonth);
      nextActiveMonth = rolledMonth < currentCalendarMonth ? currentCalendarMonth : rolledMonth;
      nextCycleId = nextActiveMonth;
    } else {
      nextActiveMonth = currentCalendarMonth;
      nextCycleId = `${currentCalendarMonth}#${Date.now()}`;
    }

    const updatedState = await updateGuildState(guildId, {
      activeMonth: nextActiveMonth,
      activeCycleId: nextCycleId,
      lastAnnouncedMonth: rollToNextMonth ? state.activeMonth : state.lastAnnouncedMonth
    });

    // 7. Reset in-memory voice timers so ongoing voice users start from 0 in the new cycle
    resetActiveVoiceTimers(guildId);

    console.log(`🎉 [CAV Catty] Đã chốt bảng xếp hạng tháng ${monthNumber} cho guild ${guildId} và reset sang cycle ${updatedState.activeCycleId}!`);

    return {
      ok: true,
      monthNumber,
      nextMonthNumber,
      channelId: channel.id,
      topFinal: standings.topFinal,
      newCycleId: updatedState.activeCycleId
    };
  } finally {
    finalizingGuilds.delete(guildId);
  }
}

/**
 * Reset all active competition points to 0 without posting a monthly announcement.
 * Preserves daily_stats and monthly_results history.
 */
async function resetCompetitionCycle(client, guildId, options = {}) {
  const { rollToNextMonth = false } = options;

  if (finalizingGuilds.has(guildId)) {
    return { ok: false, reason: 'already_finalizing' };
  }

  finalizingGuilds.add(guildId);
  try {
    await flushActiveVoiceSessions(guildId);

    const state = await getOrInitGuildState(guildId);
    const currentCalendarMonth = getCurrentMonthKeyVN();
    let nextActiveMonth = state.activeMonth;

    if (rollToNextMonth) {
      const rolledMonth = getNextMonthKey(state.activeMonth);
      nextActiveMonth = rolledMonth < currentCalendarMonth ? currentCalendarMonth : rolledMonth;
    } else {
      nextActiveMonth = currentCalendarMonth;
    }

    const nextCycleId = `${nextActiveMonth}#${Date.now()}`;
    const updatedState = await updateGuildState(guildId, {
      activeMonth: nextActiveMonth,
      activeCycleId: nextCycleId
    });

    resetActiveVoiceTimers(guildId);

    console.log(`🔄 [CAV Catty] Đã reset thủ công toàn bộ điểm guild ${guildId} sang cycle ${updatedState.activeCycleId}.`);

    return {
      ok: true,
      previousCycleId: state.activeCycleId,
      newCycleId: updatedState.activeCycleId,
      activeMonth: updatedState.activeMonth,
      monthNumber: getMonthNumberFromKey(updatedState.activeMonth)
    };
  } finally {
    finalizingGuilds.delete(guildId);
  }
}

/**
 * Check whether the current VN timestamp is at or past the end-of-month announcement trigger,
 * or whether the calendar month rolled over while the bot was offline.
 */
function shouldTriggerMonthlyFinalize(state, nowParts, announceHour = ANNOUNCE_HOUR, announceMinute = ANNOUNCE_MINUTE) {
  if (!state || !state.activeMonth) return false;
  if (state.lastAnnouncedMonth === state.activeMonth) return false;

  // Catch-up: calendar month already moved past state.activeMonth (e.g. bot was offline at 23:59)
  if (nowParts.monthKey > state.activeMonth) {
    return true;
  }

  // Exact end of the last day of the month (day 28/29/30/31 depending on month)
  if (
    nowParts.monthKey === state.activeMonth &&
    nowParts.day === nowParts.lastDayOfMonth &&
    (nowParts.hour > announceHour || (nowParts.hour === announceHour && nowParts.minute >= announceMinute))
  ) {
    return true;
  }

  return false;
}

/**
 * Check all guilds and trigger end-of-month announcement & reset when due.
 */
async function checkAndFinalizeAllGuilds(client) {
  const nowParts = getNowParts();

  for (const guild of client.guilds.cache.values()) {
    try {
      const state = await getOrInitGuildState(guild.id);
      if (shouldTriggerMonthlyFinalize(state, nowParts)) {
        const res = await finalizeAndResetMonth(client, guild.id, { rollToNextMonth: true });
        if (!res.ok && res.reason === 'missing_channel') {
          console.warn(
            `⚠️ [CAV Catty] Đã đến cuối tháng ${state.activeMonth} ở server "${guild.name}" (${guild.id}) ` +
            'nhưng chưa cấu hình ANNOUNCE_CHANNEL_ID hoặc /competition set-channel!'
          );
        }
      }
    } catch (err) {
      console.error(`[checkAndFinalizeAllGuilds] Lỗi guild ${guild.id}:`, err);
    }
  }
}

module.exports = {
  getTopLeaderboardEntries,
  getFinalCompetitionStandings,
  getCompetitionStandings,
  buildPreviewAnnouncement,
  finalizeAndResetMonth,
  resetCompetitionCycle,
  shouldTriggerMonthlyFinalize,
  checkAndFinalizeAllGuilds
};
