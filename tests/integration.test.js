const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// In-memory PostgreSQL replacement for testing messageCreate, voiceTracker, and monthlyManager end-to-end
function createMockStatsRepo() {
  const guildStates = new Map();
  const competitionStats = new Map();
  const dailyStats = new Map();
  const monthlyResults = [];

  return {
    _debug: { guildStates, competitionStats, dailyStats, monthlyResults },
    async findGuildState(guildId) {
      return guildStates.get(guildId) || null;
    },
    async createGuildStateIfMissing({ guildId, activeMonth, activeCycleId, announceChannelId }) {
      if (guildStates.has(guildId)) {
        return { created: false, state: guildStates.get(guildId) };
      }
      const state = {
        guildId,
        activeMonth,
        activeCycleId,
        lastAnnouncedMonth: null,
        announceChannelId: announceChannelId || ''
      };
      guildStates.set(guildId, state);
      return { created: true, state };
    },
    async upsertGuildState(guildId, fields) {
      const prev = guildStates.get(guildId);
      const next = {
        ...prev,
        ...(fields.activeMonth !== undefined ? { activeMonth: fields.activeMonth } : {}),
        ...(fields.activeCycleId !== undefined ? { activeCycleId: fields.activeCycleId } : {}),
        ...(Object.prototype.hasOwnProperty.call(fields, 'lastAnnouncedMonth')
          ? { lastAnnouncedMonth: fields.lastAnnouncedMonth }
          : {}),
        ...(fields.announceChannelId !== undefined ? { announceChannelId: fields.announceChannelId } : {})
      };
      guildStates.set(guildId, next);
      return next;
    },
    async countCompetitionStatsForCycle(guildId, cycleId) {
      let count = 0;
      for (const row of competitionStats.values()) {
        if (row.guildId === guildId && row.cycleId === cycleId) count++;
      }
      return count;
    },
    async backfillDailyMonthToCycle() {
      return 0;
    },
    async incrementChatMessage({ guildId, userId, username, dateStr, cycleId }) {
      const dKey = `${userId}:${guildId}:${dateStr}`;
      const dPrev = dailyStats.get(dKey) || { userId, guildId, username, dateStr, messageCount: 0, voiceDuration: 0, voiceCamDuration: 0 };
      dPrev.messageCount += 1;
      dPrev.username = username;
      dailyStats.set(dKey, dPrev);

      const cKey = `${userId}:${guildId}:${cycleId}`;
      const cPrev = competitionStats.get(cKey) || { userId, guildId, cycleId, username, messageCount: 0, voiceDuration: 0, voiceCamDuration: 0 };
      cPrev.messageCount += 1;
      cPrev.username = username;
      competitionStats.set(cKey, cPrev);
    },
    async incrementVoiceBatch(entries, dateStr) {
      for (const item of entries) {
        const dKey = `${item.userId}:${item.guildId}:${dateStr}`;
        const dPrev = dailyStats.get(dKey) || { userId: item.userId, guildId: item.guildId, username: item.username, dateStr, messageCount: 0, voiceDuration: 0, voiceCamDuration: 0 };
        dPrev.voiceDuration += item.voiceSeconds;
        dPrev.voiceCamDuration += item.camSeconds;
        dailyStats.set(dKey, dPrev);

        const cKey = `${item.userId}:${item.guildId}:${item.cycleId}`;
        const cPrev = competitionStats.get(cKey) || { userId: item.userId, guildId: item.guildId, cycleId: item.cycleId, username: item.username, messageCount: 0, voiceDuration: 0, voiceCamDuration: 0 };
        cPrev.voiceDuration += item.voiceSeconds;
        cPrev.voiceCamDuration += item.camSeconds;
        competitionStats.set(cKey, cPrev);
      }
    },
    async getCompetitionStatsByCycle(guildId, cycleId) {
      const list = [];
      for (const row of competitionStats.values()) {
        if (row.guildId === guildId && row.cycleId === cycleId) {
          list.push({
            userId: row.userId,
            username: row.username,
            messageCount: row.messageCount,
            voiceDuration: row.voiceDuration,
            voiceCamDuration: row.voiceCamDuration
          });
        }
      }
      return list;
    },
    async saveMonthlyResult(result) {
      monthlyResults.push(result);
    },
    async getRecentMonthlyResults(guildId, limit = 5) {
      return monthlyResults.filter(r => r.guildId === guildId).slice(-limit).reverse();
    }
  };
}

test('End-to-end flow: chat anti-spam, voice+cam tracking, monthly announcement, and point reset', async () => {
  const repoPath = path.resolve(__dirname, '../src/db/statsRepo.js');
  const servicePath = path.resolve(__dirname, '../src/utils/guildStateService.js');
  const voicePath = path.resolve(__dirname, '../src/utils/voiceTracker.js');
  const monthlyPath = path.resolve(__dirname, '../src/utils/monthlyManager.js');
  const msgEventPath = path.resolve(__dirname, '../src/events/messageCreate.js');
  const antiSpamPath = path.resolve(__dirname, '../src/utils/antiSpam.js');

  for (const p of [repoPath, servicePath, voicePath, monthlyPath, msgEventPath, antiSpamPath]) {
    delete require.cache[p];
  }

  const mockRepo = createMockStatsRepo();
  require.cache[repoPath] = {
    id: repoPath,
    filename: repoPath,
    loaded: true,
    exports: mockRepo
  };

  const { defaultChatAntiSpam } = require(antiSpamPath);
  defaultChatAntiSpam.reset();

  const messageCreate = require(msgEventPath);
  const { handleVoiceTransition, voiceSessions } = require(voicePath);
  const { getOrInitGuildState, updateGuildState } = require(servicePath);
  const { getCompetitionStandings, finalizeAndResetMonth } = require(monthlyPath);

  const guildId = 'g-100';
  const channelId = 'ch-announce';
  await getOrInitGuildState(guildId);
  await updateGuildState(guildId, {
    activeMonth: '2026-11',
    activeCycleId: '2026-11',
    announceChannelId: channelId
  });

  // 1. User A sends 5 rapid messages -> first 4 score, 5th is blocked by anti-spam
  for (let i = 0; i < 5; i++) {
    await messageCreate.execute({
      guild: { id: guildId },
      channelId: 'ch-chat',
      author: { id: 'u-alice', username: 'Alice', bot: false },
      member: { roles: { cache: new Map() } },
      system: false
    });
  }

  // User with No Racing role (1578425612467707956) must NOT score chat points
  await messageCreate.execute({
    guild: { id: guildId },
    channelId: 'ch-chat',
    author: { id: 'u-norace', username: 'NoRaceUser', bot: false },
    member: { roles: { cache: new Map([['1578425612467707956', { id: '1578425612467707956' }]]) } },
    system: false
  });

  // Messages in ignored channels (bot-owo / spam-bot) must NOT score chat points
  await messageCreate.execute({
    guild: { id: guildId },
    channelId: '1307136276658520114',
    author: { id: 'u-alice', username: 'Alice', bot: false },
    member: { roles: { cache: new Map() } },
    system: false
  });
  await messageCreate.execute({
    guild: { id: guildId },
    channelId: '1307136198929809509',
    author: { id: 'u-alice', username: 'Alice', bot: false },
    member: { roles: { cache: new Map() } },
    system: false
  });

  // Bot message must be ignored
  await messageCreate.execute({
    guild: { id: guildId },
    channelId: 'ch-chat',
    author: { id: 'u-bot', username: 'Bot', bot: true },
    system: false
  });

  // 2. User B sits in voice unmuted for 60s with camera ON => 60s voice + 60s cam => 2 voice pts!
  const originalNow = Date.now;
  let fakeTime = 2_000_000;
  Date.now = () => fakeTime;
  try {
    await handleVoiceTransition({
      id: 'u-bob',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: 'vc-1',
      mute: false,
      deaf: false,
      selfVideo: true,
      member: { user: { id: 'u-bob', username: 'Bob', bot: false } }
    });

    fakeTime += 60_000;

    // Bob mutes mic while keeping cam ON (mở cam tắt mic) -> switches to x1 for 60s
    await handleVoiceTransition({
      id: 'u-bob',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: 'vc-1',
      mute: true,
      deaf: false,
      selfVideo: true,
      member: { user: { id: 'u-bob', username: 'Bob', bot: false } }
    });

    fakeTime += 60_000;

    // Bob mutes & deafens (tắt mic tắt loa) -> flushes 60s x1, stops counting
    await handleVoiceTransition({
      id: 'u-bob',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: 'vc-1',
      mute: true,
      deaf: true,
      selfVideo: false,
      member: { user: { id: 'u-bob', username: 'Bob', bot: false } }
    });

    fakeTime += 120_000;

    // Bob leaves while muted+deafened -> 0 additional seconds added
    await handleVoiceTransition({
      id: 'u-bob',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: null,
      mute: true,
      deaf: true,
      selfVideo: false,
      member: { user: { id: 'u-bob', username: 'Bob', bot: false } }
    });
  } finally {
    Date.now = originalNow;
    voiceSessions.clear();
  }

  // Verify pre-finalize standings (ensure NoRaceUser earned 0 points)
  const before = await getCompetitionStandings(guildId, { includeLiveVoice: false });
  assert.equal(before.standings.users.some(u => u.userId === 'u-norace'), false);
  assert.equal(before.standings.topChat[0].userId, 'u-alice');
  assert.equal(before.standings.topChat[0].chatPoints, 4); // 5th spam msg blocked
  assert.equal(before.standings.topVoice[0].userId, 'u-bob');
  assert.equal(before.standings.topVoice[0].voicePoints, 3); // 1 min cam+mic (2) + 1 min cam+mute (1) = 3 pts

  // 3. Finalize month -> posts announcement & resets all points to 0
  const sentMessages = [];
  const mockClient = {
    guilds: {
      cache: new Map([
        [
          guildId,
          {
            id: guildId,
            channels: {
              cache: new Map([
                [
                  channelId,
                  {
                    id: channelId,
                    isTextBased: () => true,
                    send: async payload => {
                      sentMessages.push(payload);
                    }
                  }
                ]
              ])
            }
          }
        ]
      ])
    }
  };

  const res = await finalizeAndResetMonth(mockClient, guildId, { rollToNextMonth: true });
  assert.equal(res.ok, true);
  assert.equal(res.monthNumber, 11);
  assert.equal(res.nextMonthNumber, 12);
  assert.equal(res.newCycleId, '2026-12');

  assert.equal(sentMessages.length, 1);
  assert.deepEqual(sentMessages[0].allowedMentions, { parse: ['everyone', 'users'] });
  assert.ok(sentMessages[0].content.includes('📢 **KẾT QUẢ CAV – VOTRIER LẮM MỒM THÁNG 11** 🎉'));
  assert.ok(sentMessages[0].content.includes('<@u-alice>'));
  assert.ok(sentMessages[0].content.includes('<@u-bob>'));
  assert.ok(sentMessages[0].content.includes('**Hẹn gặp lại mọi người ở bảng xếp hạng tháng 12!** 🔥 @everyone'));

  // Standings after reset must be empty (all points reset to 0)
  const after = await getCompetitionStandings(guildId, { includeLiveVoice: false });
  assert.equal(after.state.activeCycleId, '2026-12');
  assert.equal(after.standings.users.length, 0);
  assert.equal(mockRepo._debug.monthlyResults.length, 1);

  // 4. Pause/Restore No Racing + manual /resetall (resetCompetitionCycle)
  const { resetCompetitionCycle } = require(monthlyPath);
  const { EXCLUDED_ROLE_IDS } = require('../src/config/competition');
  const noRaceRoleId = Array.from(EXCLUDED_ROLE_IDS)[0];

  await mockRepo.incrementVoiceBatch([{
    guildId,
    userId: 'u-300',
    username: 'User300',
    cycleId: after.state.activeCycleId,
    voiceSeconds: 18_000,
    camSeconds: 0
  }], '2026-12-04');

  let hasRole = true;
  const dynamicClient = {
    guilds: {
      cache: new Map([[guildId, {
        id: guildId,
        members: {
          cache: new Map(),
          fetch: async ({ user }) => ({
            id: user,
            roles: { cache: new Map(hasRole ? [[noRaceRoleId, { id: noRaceRoleId }]] : []) }
          })
        }
      }]])
    }
  };

  // While holding No Racing: hidden from standings, DB still retains 18,000s
  const whilePaused = await getCompetitionStandings(guildId, {
    includeLiveVoice: false,
    client: dynamicClient,
    forceRoleRefresh: true
  });
  assert.equal(whilePaused.standings.users.some(u => u.userId === 'u-300'), false);

  // When No Racing is removed: 300 voice points return immediately
  hasRole = false;
  const afterUnpaused = await getCompetitionStandings(guildId, {
    includeLiveVoice: false,
    client: dynamicClient,
    forceRoleRefresh: true
  });
  assert.equal(afterUnpaused.standings.voiceBoard[0].userId, 'u-300');
  assert.equal(afterUnpaused.standings.voiceBoard[0].voicePoints, 300);

  // Manual reset via resetCompetitionCycle wipes points back to 0 without sending announcement
  const manualReset = await resetCompetitionCycle(dynamicClient, guildId, { rollToNextMonth: false });
  assert.equal(manualReset.ok, true);
  const afterManualReset = await getCompetitionStandings(guildId, { includeLiveVoice: false });
  assert.equal(afterManualReset.standings.users.length, 0);

  // 5. Duplicate message replay (same message.id) must NOT double count, and Voice disconnect/reconcile must not accrue phantom time
  const { defaultEventQueue } = require('../src/utils/eventQueue');
  defaultEventQueue.reset();
  defaultChatAntiSpam.reset();

  const replayMsg = {
    id: 'msg-replay-999',
    guild: { id: guildId },
    channelId: 'ch-chat',
    author: { id: 'u-dedupe', username: 'DedupeUser', bot: false },
    member: { roles: { cache: new Map() } },
    system: false
  };
  await messageCreate.execute(replayMsg);
  await messageCreate.execute(replayMsg); // exact replay on RESUME -> ignored

  const afterReplay = await getCompetitionStandings(guildId, { includeLiveVoice: false });
  const dedupeRow = afterReplay.standings.users.find(u => u.userId === 'u-dedupe');
  assert.equal(dedupeRow.chatPoints, 1);

  const {
    pauseVoiceSessionsOnDisconnect,
    reconcileActiveVoices,
    getVoiceTrackerStatus
  } = require(voicePath);

  const origNow = Date.now;
  let simTime = 5_000_000;
  Date.now = () => simTime;
  try {
    await handleVoiceTransition({
      id: 'u-stayer',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: 'vc-1',
      mute: false,
      deaf: false,
      selfVideo: false,
      member: { user: { id: 'u-stayer', username: 'Stayer', bot: false } }
    });
    await handleVoiceTransition({
      id: 'u-leaver',
      guild: { id: guildId, afkChannelId: 'vc-afk' },
      channelId: 'vc-1',
      mute: false,
      deaf: false,
      selfVideo: false,
      member: { user: { id: 'u-leaver', username: 'Leaver', bot: false } }
    });

    simTime += 60_000; // 1 min before disconnect -> both earn 60s
    await pauseVoiceSessionsOnDisconnect();
    assert.equal(getVoiceTrackerStatus().pausedByDisconnect, true);

    simTime += 300_000; // 5 min disconnected while u-leaver left Discord

    // Reconcile on RESUME: only u-stayer is still in voiceStates.cache
    reconcileActiveVoices({
      guilds: {
        cache: new Map([[guildId, {
          id: guildId,
          afkChannelId: 'vc-afk',
          voiceStates: {
            cache: new Map([['u-stayer', {
              id: 'u-stayer',
              guild: { id: guildId, afkChannelId: 'vc-afk' },
              channelId: 'vc-1',
              mute: false,
              deaf: false,
              selfVideo: false,
              member: { user: { id: 'u-stayer', username: 'Stayer', bot: false } }
            }]])
          }
        }]])
      }
    });

    assert.equal(getVoiceTrackerStatus().pausedByDisconnect, false);
    assert.equal(voiceSessions.size, 1); // u-leaver pruned, u-stayer retained cleanly

    const reconciledStandings = await getCompetitionStandings(guildId, { includeLiveVoice: true });
    const stayer = reconciledStandings.standings.users.find(u => u.userId === 'u-stayer');
    const leaver = reconciledStandings.standings.users.find(u => u.userId === 'u-leaver');
    assert.equal(stayer.voiceDuration, 60); // no phantom 300s from disconnect gap!
    assert.equal(leaver.voiceDuration, 60);
  } finally {
    Date.now = origNow;
    voiceSessions.clear();
  }
});
