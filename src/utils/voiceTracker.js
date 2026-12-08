const {
  IGNORED_VOICE_CHANNEL_IDS,
  VOICE_SYNC_INTERVAL_MS
} = require('../config/competition');
const { recordVoiceBatch } = require('./guildStateService');
const { hasExcludedRole, resolveGuildMember } = require('./roleHelper');

// In-memory map: `${guildId}:${userId}` -> {
//   guildId, userId, username, channelId, isEligible, hasCam, lastTick
// }
const voiceSessions = new Map();

const VOICE_ROLE_REFRESH_MS = 180 * 1000;
let syncTimer = null;
let trackedClient = null;
let gatewayPaused = false;
let lastSyncAt = null;
let restRefreshGuard = () => false;

function setRestRefreshGuard(fn) {
  restRefreshGuard = typeof fn === 'function' ? fn : () => false;
}

function getSessionKey(guildId, userId) {
  return `${guildId}:${userId}`;
}

/**
 * Determine whether a Discord VoiceState is eligible to earn voice points.
 * Rules:
 * - User is in a voice channel (not null)
 * - User is not a bot
 * - User does NOT have an excluded ("No Racing") role
 * - Channel is not the guild's AFK channel and not in IGNORED_VOICE_CHANNEL_IDS
 * - Speaker/audio is NOT deafened (selfDeaf or serverDeaf)
 * - Either mic is NOT muted (x1 normal, or x2 if cam ON), OR cam is ON with mic muted (x1)
 * - Muted + deafened (or muted without cam) -> NOT counted
 *
 * @param {import('discord.js').VoiceState} voiceState
 */
function isVoiceStateEligible(voiceState) {
  if (!voiceState || !voiceState.channelId) return false;
  if (voiceState.member?.user?.bot) return false;
  if (hasExcludedRole(voiceState.member)) return false;
  if (voiceState.guild?.afkChannelId && voiceState.channelId === voiceState.guild.afkChannelId) {
    return false;
  }
  if (IGNORED_VOICE_CHANNEL_IDS.has(voiceState.channelId)) return false;
  if (voiceState.deaf) return false; // covers selfDeaf || serverDeaf
  if (voiceState.mute && !voiceState.selfVideo) return false; // muted without cam -> not counted
  return true;
}

/**
 * Determine whether a VoiceState earns the x2 camera bonus:
 * requires camera ON + mic unmuted + speaker undeafened.
 * (Camera ON + mic muted still earns x1 via isVoiceStateEligible, not x2.)
 *
 * @param {import('discord.js').VoiceState} voiceState
 */
function isVoiceCamBonusEligible(voiceState) {
  if (!isVoiceStateEligible(voiceState)) return false;
  return Boolean(voiceState.selfVideo) && !voiceState.mute && !voiceState.deaf;
}

/**
 * Extract elapsed whole seconds from a session up to `now` and advance `lastTick`.
 * Keeps sub-second remainder intact when eligible so no time is dropped across sync ticks.
 */
function consumeSessionElapsed(session, now = Date.now()) {
  if (!session) return { voiceSeconds: 0, camSeconds: 0 };

  if (!session.isEligible) {
    session.lastTick = now;
    return { voiceSeconds: 0, camSeconds: 0 };
  }

  const elapsedSeconds = Math.floor((now - session.lastTick) / 1000);
  if (elapsedSeconds <= 0) {
    return { voiceSeconds: 0, camSeconds: 0 };
  }

  session.lastTick += elapsedSeconds * 1000;

  return {
    voiceSeconds: elapsedSeconds,
    camSeconds: session.hasCam ? elapsedSeconds : 0
  };
}

/**
 * Handle any voice state transition (join, leave, mute/unmute, deaf/undeaf, cam on/off, channel move).
 * Flushes elapsed time under previous state before applying new state.
 *
 * @param {import('discord.js').VoiceState} newState
 */
async function handleVoiceTransition(newState) {
  if (newState.member?.user?.bot) return;

  const guildId = newState.guild.id;
  const userId = newState.id;
  const username = newState.member?.user?.username || 'Unknown';
  const key = getSessionKey(guildId, userId);
  const now = Date.now();

  const existing = voiceSessions.get(key);
  let delta = { voiceSeconds: 0, camSeconds: 0 };

  if (existing) {
    delta = consumeSessionElapsed(existing, now);
  }

  // User left voice completely
  if (!newState.channelId) {
    voiceSessions.delete(key);
    if (delta.voiceSeconds > 0 || delta.camSeconds > 0) {
      try {
        await recordVoiceBatch([{
          guildId,
          userId,
          username,
          voiceSeconds: delta.voiceSeconds,
          camSeconds: delta.camSeconds
        }]);
      } catch (err) {
        console.error('[handleVoiceTransition] Lỗi lưu DB khi thoát voice:', err.message);
      }
    }
    return;
  }

  const eligible = isVoiceStateEligible(newState);
  const hasCam = isVoiceCamBonusEligible(newState);

  // Flush accumulated seconds under previous state before switching flags
  if (delta.voiceSeconds > 0 || delta.camSeconds > 0) {
    try {
      await recordVoiceBatch([{
        guildId,
        userId,
        username,
        voiceSeconds: delta.voiceSeconds,
        camSeconds: delta.camSeconds
      }]);
    } catch (err) {
      console.error('[handleVoiceTransition] Lỗi lưu DB khi đổi trạng thái voice:', err.message);
    }
  }

  voiceSessions.set(key, {
    guildId,
    userId,
    username,
    channelId: newState.channelId,
    isEligible: eligible,
    hasCam,
    lastTick: now,
    lastRoleCheckAt: now
  });
}

/**
 * Flush elapsed eligible seconds for active voice sessions (all guilds or one specific guild).
 *
 * @param {string | null} [targetGuildId=null]
 */
async function flushActiveVoiceSessions(targetGuildId = null) {
  if (voiceSessions.size === 0) return;

  const now = Date.now();
  const batch = [];

  for (const session of voiceSessions.values()) {
    if (targetGuildId && session.guildId !== targetGuildId) continue;

    // Re-verify live No Racing role status periodically (every 3 min) unless in REST 429 cooldown
    if (trackedClient) {
      const guild = trackedClient.guilds?.cache?.get(session.guildId);
      if (guild) {
        const shouldRefreshFromRest =
          !restRefreshGuard() &&
          (!session.lastRoleCheckAt || (now - session.lastRoleCheckAt >= VOICE_ROLE_REFRESH_MS));
        const member = shouldRefreshFromRest
          ? await resolveGuildMember(guild, session.userId, { force: true })
          : (guild.members?.cache?.get(session.userId) || guild.voiceStates?.cache?.get(session.userId)?.member || null);
        if (shouldRefreshFromRest) {
          session.lastRoleCheckAt = now;
        }
        const excludedNow = hasExcludedRole(member);
        if (excludedNow && session.isEligible) {
          session.isEligible = false;
          session.lastTick = now;
          continue;
        }
        if (!excludedNow && !session.isEligible) {
          const liveVoiceState = guild.voiceStates?.cache?.get(session.userId);
          if (liveVoiceState && isVoiceStateEligible({ ...liveVoiceState, member: member || liveVoiceState.member })) {
            const refreshedState = { ...liveVoiceState, member: member || liveVoiceState.member };
            session.isEligible = true;
            session.hasCam = isVoiceCamBonusEligible(refreshedState);
            session.lastTick = now;
            continue;
          }
        }
      }
    }

    const delta = consumeSessionElapsed(session, now);
    if (delta.voiceSeconds > 0 || delta.camSeconds > 0) {
      batch.push({
        guildId: session.guildId,
        userId: session.userId,
        username: session.username,
        voiceSeconds: delta.voiceSeconds,
        camSeconds: delta.camSeconds
      });
    }
  }

  if (batch.length > 0) {
    try {
      await recordVoiceBatch(batch);
      lastSyncAt = new Date().toISOString();
    } catch (err) {
      console.error('[flushActiveVoiceSessions Lỗi]', err.message);
    }
  }
}

/**
 * Reset active voice timers for a guild (used right after monthly reset so ongoing voice users
 * start accumulating cleanly from 0 for the new month).
 */
function resetActiveVoiceTimers(targetGuildId) {
  const now = Date.now();
  for (const session of voiceSessions.values()) {
    if (!targetGuildId || session.guildId === targetGuildId) {
      session.lastTick = now;
    }
  }
}

/**
 * Get unsaved in-memory voice seconds for real-time display in /stats and /leaderboard.
 * Returns Map<userId, { voiceSeconds: number, camSeconds: number }>.
 */
function getLiveUnsavedVoiceMap(guildId) {
  const now = Date.now();
  const result = new Map();

  for (const session of voiceSessions.values()) {
    if (session.guildId !== guildId || !session.isEligible) continue;
    const elapsedSeconds = Math.floor((now - session.lastTick) / 1000);
    if (elapsedSeconds <= 0) continue;
    result.set(session.userId, {
      username: session.username,
      voiceSeconds: elapsedSeconds,
      camSeconds: session.hasCam ? elapsedSeconds : 0
    });
  }

  return result;
}

/**
 * Flush earned voice seconds right up to Gateway disconnect and freeze timers so no phantom
 * voice time accrues while the bot has no live Discord Gateway connection.
 */
async function pauseVoiceSessionsOnDisconnect() {
  gatewayPaused = true;
  await flushActiveVoiceSessions();
  const now = Date.now();
  for (const session of voiceSessions.values()) {
    session.isEligible = false;
    session.lastTick = now;
  }
}

/**
 * Reconcile active voice sessions with Discord's live voice state cache (on boot, READY, or RESUME).
 * Removes members who left while disconnected and restarts timers cleanly from `now` without double-counting.
 */
function reconcileActiveVoices(client) {
  trackedClient = client;
  gatewayPaused = false;
  let eligibleCount = 0;
  let totalCount = 0;
  const now = Date.now();
  const liveKeys = new Set();

  client.guilds.cache.forEach(guild => {
    guild.voiceStates.cache.forEach(voiceState => {
      if (voiceState.channelId && !voiceState.member?.user?.bot) {
        totalCount += 1;
        const eligible = isVoiceStateEligible(voiceState);
        if (eligible) eligibleCount += 1;
        const key = getSessionKey(guild.id, voiceState.id);
        liveKeys.add(key);
        voiceSessions.set(key, {
          guildId: guild.id,
          userId: voiceState.id,
          username: voiceState.member?.user?.username || 'Unknown',
          channelId: voiceState.channelId,
          isEligible: eligible,
          hasCam: isVoiceCamBonusEligible(voiceState),
          lastTick: now,
          lastRoleCheckAt: now
        });
      }
    });
  });

  let removedCount = 0;
  for (const key of voiceSessions.keys()) {
    if (!liveKeys.has(key)) {
      voiceSessions.delete(key);
      removedCount += 1;
    }
  }

  console.log(
    `🎙️ [Voice Reconcile] ${totalCount} thành viên đang trong Voice (${eligibleCount} hợp lệ` +
    `${removedCount > 0 ? `, đã dọn ${removedCount} phiên rời phòng lúc mất kết nối` : ''}).`
  );
}

function scanActiveVoices(client) {
  reconcileActiveVoices(client);
}

function getVoiceTrackerStatus() {
  return {
    activeSessions: voiceSessions.size,
    pausedByDisconnect: gatewayPaused,
    lastSyncAt
  };
}

/**
 * Start periodic DB sync loop for active voice sessions.
 */
function startVoiceSyncLoop() {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    if (gatewayPaused) return;
    flushActiveVoiceSessions().catch(err => {
      console.error('[VoiceSyncLoop Lỗi]', err);
    });
  }, VOICE_SYNC_INTERVAL_MS);
  console.log(`🔄 Đã kích hoạt đồng bộ Voice Real-time mỗi ${VOICE_SYNC_INTERVAL_MS / 1000}s.`);
}

module.exports = {
  voiceSessions,
  isVoiceStateEligible,
  isVoiceCamBonusEligible,
  consumeSessionElapsed,
  handleVoiceTransition,
  flushActiveVoiceSessions,
  pauseVoiceSessionsOnDisconnect,
  reconcileActiveVoices,
  resetActiveVoiceTimers,
  getLiveUnsavedVoiceMap,
  scanActiveVoices,
  startVoiceSyncLoop,
  setRestRefreshGuard,
  getVoiceTrackerStatus
};
