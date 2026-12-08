const test = require('node:test');
const assert = require('node:assert/strict');

const { ChatAntiSpam } = require('../src/utils/antiSpam');
const {
  isVoiceStateEligible,
  isVoiceCamBonusEligible,
  consumeSessionElapsed
} = require('../src/utils/voiceTracker');
const {
  calculateCompetitionStandings,
  buildMonthlyAnnouncement
} = require('../src/utils/scoring');
const {
  getDaysInMonth,
  getNowParts,
  getNextMonthKey,
  getNextMonthNumber
} = require('../src/utils/dateHelper');
const { shouldTriggerMonthlyFinalize } = require('../src/utils/monthlyManager');
const { shouldUseSSL } = require('../src/utils/connectDB');
const { buildDailyTimeframeWhere } = require('../src/db/statsRepo');

test('ChatAntiSpam: counts at most 4 messages inside any 10s window', () => {
  const antiSpam = new ChatAntiSpam({
    threshold: 4,
    windowMs: 10_000
  });

  const g = 'guild-1';
  const u = 'user-1';
  const t0 = 1_000_000;

  assert.equal(antiSpam.checkAndRecord(g, u, t0).allowed, true);
  assert.equal(antiSpam.checkAndRecord(g, u, t0 + 1000).allowed, true);
  assert.equal(antiSpam.checkAndRecord(g, u, t0 + 2000).allowed, true);
  assert.equal(antiSpam.checkAndRecord(g, u, t0 + 3000).allowed, true);

  // 5th message inside the same 10s window does not score and does not extend the window
  const fifth = antiSpam.checkAndRecord(g, u, t0 + 4000);
  assert.equal(fifth.allowed, false);
  assert.equal(fifth.reason, 'rate_limit');
  assert.equal(antiSpam.checkAndRecord(g, u, t0 + 9000).allowed, false);

  // Another user in the same guild is unaffected
  assert.equal(antiSpam.checkAndRecord(g, 'user-2', t0 + 4000).allowed, true);

  // Once the oldest counted message falls out of the 10s window, a new message scores
  assert.equal(antiSpam.checkAndRecord(g, u, t0 + 10_000).allowed, true);
});

test('Voice eligibility & cam multiplier: cam+mic+deaf=0, cam+mute=x1, nocam+mic=x1, cam+mic+speaker=x2', () => {
  const baseState = {
    channelId: 'vc-1',
    mute: false,
    deaf: false,
    selfVideo: false,
    guild: { afkChannelId: 'vc-afk' },
    member: { user: { bot: false } }
  };

  // Mở mic + mở loa (không cam) => x1
  assert.equal(isVoiceStateEligible(baseState), true);
  assert.equal(isVoiceCamBonusEligible(baseState), false);

  // Mở cam + mở mic + mở loa đầy đủ => x2
  const fullCam = { ...baseState, selfVideo: true };
  assert.equal(isVoiceStateEligible(fullCam), true);
  assert.equal(isVoiceCamBonusEligible(fullCam), true);

  // Mở cam + tắt mic (vẫn mở loa) => x1 (NOT x2!)
  const camMuted = { ...baseState, mute: true, selfVideo: true };
  assert.equal(isVoiceStateEligible(camMuted), true);
  assert.equal(isVoiceCamBonusEligible(camMuted), false);

  // Tắt mic không cam => không tính
  assert.equal(isVoiceStateEligible({ ...baseState, mute: true, selfVideo: false }), false);

  // Tắt mic + tắt loa (hoặc tắt loa dù mở cam) => không tính
  assert.equal(isVoiceStateEligible({ ...baseState, mute: true, deaf: true }), false);
  assert.equal(isVoiceStateEligible({ ...baseState, mute: true, deaf: true, selfVideo: true }), false);
  assert.equal(isVoiceStateEligible({ ...baseState, deaf: true, selfVideo: true }), false);

  // Rời phòng, kênh AFK, hoặc bot => không tính
  assert.equal(isVoiceStateEligible({ ...baseState, channelId: null }), false);
  assert.equal(isVoiceStateEligible({ ...baseState, channelId: 'vc-afk' }), false);
  assert.equal(isVoiceStateEligible({ ...baseState, member: { user: { bot: true } } }), false);
});

test('Voice session elapsed accumulation: 1x normal, 2x camera, no time lost across ticks', () => {
  const start = 1_000_000;
  const session = {
    isEligible: true,
    hasCam: false,
    lastTick: start
  };

  // 30.5 seconds without cam -> 30s normal, preserves 500ms remainder
  const d1 = consumeSessionElapsed(session, start + 30_500);
  assert.deepEqual(d1, { voiceSeconds: 30, camSeconds: 0 });
  assert.equal(session.lastTick, start + 30_000);

  // Turn cam on at +30.5s; 29.5s later (total +60s) -> 30s with cam
  session.hasCam = true;
  const d2 = consumeSessionElapsed(session, start + 60_000);
  assert.deepEqual(d2, { voiceSeconds: 30, camSeconds: 30 });
  assert.equal(session.lastTick, start + 60_000);

  // Ineligible (muted) discards elapsed time
  session.isEligible = false;
  const d3 = consumeSessionElapsed(session, start + 120_000);
  assert.deepEqual(d3, { voiceSeconds: 0, camSeconds: 0 });
  assert.equal(session.lastTick, start + 120_000);
});

test('Competition scoring & monthly announcement match CAV Catty screenshot rules', () => {
  const standings = calculateCompetitionStandings([
    // Top 1 Chat (500 msgs) + Top 2 Voice (120 mins = 120đ voice) => 5đ text + 3đ voice = 8đ final
    { userId: '111', username: 'Rể Đài Loan', messageCount: 500, voiceDuration: 7200, voiceCamDuration: 0 },
    // Top 1 Voice (100 mins with cam x2 = 200đ voice) + 0 Chat => 5đ voice = 5đ final
    { userId: '222', username: '.', messageCount: 0, voiceDuration: 6000, voiceCamDuration: 6000 },
    // Top 2 Chat (300 msgs) + Top 3 Voice (60 mins = 60đ voice) => 3đ text + 1đ voice = 4đ final
    { userId: '333', username: 'Takashimaya', messageCount: 300, voiceDuration: 3600, voiceCamDuration: 0 },
    // Top 3 Chat (100 msgs) + 0 Voice => 1đ text = 1đ final
    { userId: '444', username: 'RunnerUp', messageCount: 100, voiceDuration: 0, voiceCamDuration: 0 }
  ]);

  assert.equal(standings.topFinal.length, 3);
  assert.equal(standings.topFinal[0].userId, '111');
  assert.equal(standings.topFinal[0].totalFinal, 8);
  assert.equal(standings.topFinal[1].userId, '222');
  assert.equal(standings.topFinal[1].totalFinal, 5);
  assert.equal(standings.topFinal[2].userId, '333');
  assert.equal(standings.topFinal[2].totalFinal, 4);

  const msgNov = buildMonthlyAnnouncement({
    monthNumber: 11,
    topFinal: standings.topFinal
  });

  assert.ok(msgNov.includes('📢 **KẾT QUẢ CAV – VOTRIER LẮM MỒM THÁNG 11** 🎉'));
  assert.ok(msgNov.includes('🏆 **BẢNG VINH DANH THÁNG 11**'));
  assert.ok(msgNov.includes('🥇 **TOP 1:** <@111> Với 8đ (5đ text và 3đ voice): 200.000'));
  assert.ok(msgNov.includes('🥈 **TOP 2:** <@222> Với 5đ Voice: 90.000'));
  assert.ok(msgNov.includes('🥉 **TOP 3:** <@333> Với 4đ (3đ text và 1đ voice): 40.000'));
  assert.ok(msgNov.includes('DM cho Catty mã QR để nhận thưởng nha.'));
  assert.ok(msgNov.includes('**Hẹn gặp lại mọi người ở bảng xếp hạng tháng 12!** 🔥 @everyone'));

  // December rolls over to month 1
  const msgDec = buildMonthlyAnnouncement({
    monthNumber: 12,
    topFinal: standings.topFinal
  });
  assert.ok(msgDec.includes('**Hẹn gặp lại mọi người ở bảng xếp hạng tháng 1!** 🔥 @everyone'));
});

test('Last-day-of-month detection handles 28, 29, 30, and 31-day months accurately', () => {
  assert.equal(getDaysInMonth(2026, 2), 28);
  assert.equal(getDaysInMonth(2024, 2), 29);
  assert.equal(getDaysInMonth(2026, 11), 30);
  assert.equal(getDaysInMonth(2026, 12), 31);
  assert.equal(getNextMonthKey('2026-12'), '2027-01');
  assert.equal(getNextMonthNumber(12), 1);

  const novState = { activeMonth: '2026-11', lastAnnouncedMonth: null };
  // Nov 29 23:59 VN (16:59 UTC) -> false
  assert.equal(
    shouldTriggerMonthlyFinalize(novState, getNowParts(new Date('2026-11-29T16:59:00Z'))),
    false
  );
  // Nov 30 23:58 VN (16:58 UTC) -> false
  assert.equal(
    shouldTriggerMonthlyFinalize(novState, getNowParts(new Date('2026-11-30T16:58:00Z'))),
    false
  );
  // Nov 30 23:59 VN (16:59 UTC) -> true!
  assert.equal(
    shouldTriggerMonthlyFinalize(novState, getNowParts(new Date('2026-11-30T16:59:00Z'))),
    true
  );

  const decState = { activeMonth: '2026-12', lastAnnouncedMonth: '2026-11' };
  // Dec 30 23:59 VN -> false (Dec has 31 days)
  assert.equal(
    shouldTriggerMonthlyFinalize(decState, getNowParts(new Date('2026-12-30T16:59:00Z'))),
    false
  );
  // Dec 31 23:59 VN -> true!
  assert.equal(
    shouldTriggerMonthlyFinalize(decState, getNowParts(new Date('2026-12-31T16:59:00Z'))),
    true
  );

  // Offline catch-up on Dec 1 if Nov wasn't announced yet
  assert.equal(
    shouldTriggerMonthlyFinalize(novState, getNowParts(new Date('2026-12-01T01:00:00Z'))),
    true
  );

  // Already announced -> never duplicate
  assert.equal(
    shouldTriggerMonthlyFinalize(
      { activeMonth: '2026-11', lastAnnouncedMonth: '2026-11' },
      getNowParts(new Date('2026-12-01T01:00:00Z'))
    ),
    false
  );
});

test('PostgreSQL SSL detection and parameterized SQL timeframe builder work cleanly', () => {
  assert.equal(shouldUseSSL('postgresql://user:pass@localhost:5432/cav_catty'), false);
  assert.equal(shouldUseSSL('postgresql://user:pass@ep-cool.neon.tech/neondb?sslmode=require'), true);
  assert.equal(shouldUseSSL('postgresql://user:pass@db.project.supabase.co:5432/postgres'), true);

  const todaySql = buildDailyTimeframeWhere('today', 3);
  assert.equal(todaySql.clause, 'stat_date = $3');
  assert.equal(todaySql.params.length, 1);

  const weekSql = buildDailyTimeframeWhere('week', 2);
  assert.equal(weekSql.clause, 'stat_date = ANY($2::text[])');
  assert.equal(weekSql.params[0].length, 7);

  const allSql = buildDailyTimeframeWhere('all', 2);
  assert.equal(allSql.clause, 'TRUE');
  assert.deepEqual(allSql.params, []);
});

const { EXCLUDED_ROLE_IDS, IGNORED_TEXT_CHANNEL_IDS, LEADERBOARD_ALLOWED_ROLE_IDS } = require('../src/config/competition');
const {
  hasExcludedRole,
  hasHigherRoleThanBot,
  checkCommandAccess,
  resolveGuildMember,
  invalidateMemberCache,
  clearMemberRoleCache,
  takeTopNonExcluded
} = require('../src/utils/roleHelper');
const { renderLeaderboardCard } = require('../src/utils/leaderboardImage');

test('Default ignored text channels exclude bot-owo and spam-bot', () => {
  assert.equal(IGNORED_TEXT_CHANNEL_IDS.has('1307136276658520114'), true);
  assert.equal(IGNORED_TEXT_CHANNEL_IDS.has('1307136198929809509'), true);
});

test('No Racing role (1578425612467707956) is excluded by default across voice and role helpers', () => {
  assert.equal(EXCLUDED_ROLE_IDS.has('1578425612467707956'), true);

  const memberWithNoRacing = {
    user: { bot: false },
    roles: { cache: new Map([['1578425612467707956', { id: '1578425612467707956' }]]) }
  };
  const normalMember = {
    user: { bot: false },
    roles: { cache: new Map([['999999999', { id: '999999999' }]]) }
  };

  assert.equal(hasExcludedRole(memberWithNoRacing), true);
  assert.equal(hasExcludedRole(normalMember), false);

  assert.equal(
    isVoiceStateEligible({
      channelId: 'vc-1',
      mute: false,
      deaf: false,
      selfVideo: true,
      guild: { afkChannelId: 'vc-afk' },
      member: memberWithNoRacing
    }),
    false
  );
});

test('hasHigherRoleThanBot enforces strictly higher role position than bot role', async () => {
  const makeInteraction = ({ userId = 'u-1', ownerId = 'owner-1', callerPos, botPos }) => ({
    user: { id: userId },
    guild: {
      ownerId,
      members: {
        me: { roles: { highest: { id: 'bot-role', name: 'CAV Catty', position: botPos } } }
      }
    },
    member: {
      roles: { highest: { id: 'user-role', name: 'Member', position: callerPos } }
    }
  });

  assert.equal((await hasHigherRoleThanBot(makeInteraction({ callerPos: 10, botPos: 5 }))).allowed, true);
  assert.equal((await hasHigherRoleThanBot(makeInteraction({ callerPos: 5, botPos: 5 }))).allowed, false);
  assert.equal((await hasHigherRoleThanBot(makeInteraction({ callerPos: 3, botPos: 5 }))).allowed, false);
  assert.equal(
    (await hasHigherRoleThanBot(makeInteraction({ userId: 'owner-1', ownerId: 'owner-1', callerPos: 1, botPos: 50 }))).allowed,
    true
  );
});

test('checkCommandAccess allows role 1252662774174318696 ONLY for /textleaderboard and /voiceleaderboard', async () => {
  assert.equal(LEADERBOARD_ALLOWED_ROLE_IDS.has('1252662774174318696'), true);

  const makeModInteraction = ({ commandName, hasModRole = true, callerPos = 3, botPos = 50 }) => ({
    commandName,
    user: { id: 'u-mod' },
    guild: {
      ownerId: 'owner-1',
      members: {
        me: { roles: { highest: { id: 'bot-role', name: 'CAV Catty', position: botPos } } }
      }
    },
    member: {
      roles: {
        highest: { id: 'user-role', name: 'Moderator', position: callerPos },
        cache: new Map(hasModRole ? [['1252662774174318696', { id: '1252662774174318696' }]] : [])
      }
    }
  });

  // Moderator lower than bot role -> ALLOWED for /textleaderboard and /voiceleaderboard
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'textleaderboard' }))).allowed, true);
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'voiceleaderboard' }))).allowed, true);

  // Moderator lower than bot role -> BLOCKED for /checkuser, /competition, /resetall
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'checkuser' }))).allowed, false);
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'competition' }))).allowed, false);
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'resetall' }))).allowed, false);

  // Regular member without Moderator role -> BLOCKED for /textleaderboard and /voiceleaderboard
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'textleaderboard', hasModRole: false }))).allowed, false);
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'voiceleaderboard', hasModRole: false }))).allowed, false);

  // User higher than bot role -> ALLOWED for all commands including /checkuser
  assert.equal((await checkCommandAccess(makeModInteraction({ commandName: 'checkuser', hasModRole: false, callerPos: 60 }))).allowed, true);
});

test('webServer.buildHealthStatus reports 503-ready degraded state when Discord is disconnected', () => {
  const startWebServer = require('../src/utils/webServer');
  const offlineStatus = startWebServer.buildHealthStatus({ isReady: () => false }, 'REST 429');
  assert.equal(offlineStatus.discordReady, false);
  assert.equal(offlineStatus.status, 'degraded');
  assert.equal(offlineStatus.lastDiscordError, 'REST 429');

  const onlineStatus = startWebServer.buildHealthStatus(
    { isReady: () => true, user: { tag: 'CAV Catty#1234' }, ws: { status: 0, ping: 42 } },
    null
  );
  assert.equal(onlineStatus.discordReady, true);
  assert.equal(onlineStatus.status, 'online');
  assert.equal(onlineStatus.botTag, 'CAV Catty#1234');
});

test('resolveGuildMember caches forced fetches within TTL and supports invalidation/bypass', async () => {
  clearMemberRoleCache();
  let fetchCalls = 0;
  const cache = new Map();

  const guild = {
    id: 'g-cache',
    members: {
      cache,
      fetch: async ({ user }) => {
        fetchCalls += 1;
        if (user === 'u-gone') {
          const err = new Error('Unknown Member');
          err.code = 10007;
          throw err;
        }
        const member = { id: user, roles: { cache: new Map() } };
        cache.set(user, member);
        return member;
      }
    }
  };

  await resolveGuildMember(guild, 'u-1', { force: true });
  await resolveGuildMember(guild, 'u-1', { force: true });
  assert.equal(fetchCalls, 1);

  // Explicit bypassCache or invalidate forces a fresh REST call
  await resolveGuildMember(guild, 'u-1', { force: true, bypassCache: true });
  assert.equal(fetchCalls, 2);

  invalidateMemberCache('g-cache', 'u-1');
  await resolveGuildMember(guild, 'u-1', { force: true });
  assert.equal(fetchCalls, 3);

  // Negative cache for departed members (10007)
  assert.equal(await resolveGuildMember(guild, 'u-gone', { force: true }), null);
  assert.equal(await resolveGuildMember(guild, 'u-gone', { force: true }), null);
  assert.equal(fetchCalls, 4);
});

test('checkCommandAccess uses fast-path for leaderboard role without REST fetchMe and resolves API member roles', async () => {
  let fetchMeCalls = 0;
  const modFastInteraction = {
    commandName: 'textleaderboard',
    user: { id: 'u-mod' },
    guild: {
      id: 'g-1',
      ownerId: 'owner-1',
      members: {
        me: null,
        fetchMe: async () => {
          fetchMeCalls += 1;
          return { roles: { highest: { id: 'bot-role', name: 'CAV Catty', position: 80 } } };
        }
      }
    },
    member: {
      roles: ['1252662774174318696']
    }
  };

  const fastAccess = await checkCommandAccess(modFastInteraction);
  assert.equal(fastAccess.allowed, true);
  assert.equal(fastAccess.reason, 'leaderboard_role');
  assert.equal(fetchMeCalls, 0);

  // Higher-role check works on raw API string[] roles using guild.roles.cache
  const apiMemberAdminInteraction = {
    commandName: 'checkuser',
    user: { id: 'u-admin' },
    guild: {
      id: 'g-1',
      ownerId: 'owner-1',
      roles: {
        cache: new Map([
          ['g-1', { id: 'g-1', name: '@everyone', position: 0 }],
          ['admin-role', { id: 'admin-role', name: 'Admin', position: 95 }]
        ])
      },
      members: {
        me: { roles: { highest: { id: 'bot-role', name: 'CAV Catty', position: 80 } } }
      }
    },
    member: {
      roles: ['admin-role']
    }
  };
  assert.equal((await checkCommandAccess(apiMemberAdminInteraction)).allowed, true);
});

test('takeTopNonExcluded stops fetching Discord members once limit is satisfied', async () => {
  clearMemberRoleCache();
  let fetchCalls = 0;
  const entries = Array.from({ length: 50 }, (_, i) => ({ userId: `u-${i}`, chatPoints: 100 - i }));
  const guild = {
    id: 'g-top',
    members: {
      cache: new Map(),
      fetch: async ({ user }) => {
        fetchCalls += 1;
        // Mark u-1 as No Racing so we need to inspect 11 candidates (3 chunks = 15 calls max) instead of all 50
        const hasNoRace = user === 'u-1';
        return {
          id: user,
          roles: { cache: new Map(hasNoRace ? [['1578425612467707956', { id: '1578425612467707956' }]] : []) }
        };
      }
    }
  };

  const top10 = await takeTopNonExcluded(guild, entries, 10, { forceRefresh: true });
  assert.equal(top10.length, 10);
  assert.equal(top10.some(e => e.userId === 'u-1'), false);
  assert.ok(fetchCalls <= 15, `Expected <= 15 fetches, got ${fetchCalls}`);
});

test('gatewayGuard enforces single login attempt, stops on fatal 401/4004 auth, and tracks 10m invalid requests', async () => {
  const {
    InvalidRequestTracker,
    createLoginController,
    isFatalAuthError
  } = require('../src/utils/gatewayGuard');

  const tracker = new InvalidRequestTracker({ windowMs: 600_000, warnThreshold: 3 });

  // 429 scope='shared' updates retryAfter without burning invalid request quota
  const sharedRes = tracker.recordHttpResponse({
    status: 429,
    method: 'GET',
    path: '/channels/1',
    retryAfterSeconds: 30,
    scope: 'shared'
  }, 1_000_000);
  assert.equal(sharedRes.invalidCount10m, 0);
  assert.equal(tracker.getRetryAfterRemainingSeconds(1_005_000), 25);

  // 429 scope='user' + 403 + 401 count toward 10m invalid request limit and trigger early warning
  tracker.recordHttpResponse({ status: 429, path: '/gateway/bot', retryAfterSeconds: 600, scope: 'user' }, 1_001_000);
  tracker.recordHttpResponse({ status: 403, path: '/guilds/1' }, 1_002_000);
  const third = tracker.recordHttpResponse({ status: 401, path: '/users/@me' }, 1_003_000);
  assert.equal(third.invalidCount10m, 3);
  assert.equal(third.shouldWarn, true);

  // Old entries outside window prune cleanly
  tracker.prune(1_605_000);
  assert.equal(tracker.getSnapshot(1_605_000).invalidRequests10m, 0);

  // Login lock: allows only 1 loginBot() call per process
  let loginCalls = 0;
  const silentLogger = { log: () => {}, warn: () => {}, error: () => {} };
  const ctrl = createLoginController({
    client: {
      login: async () => {
        loginCalls += 1;
        return 'ok';
      }
    },
    getToken: () => 'tok',
    tracker,
    logger: silentLogger
  });

  const first = await ctrl.loginBot();
  const second = await ctrl.loginBot();
  assert.equal(first.started, true);
  assert.equal(second.started, false);
  assert.equal(second.reason, 'already_started');
  assert.equal(loginCalls, 1);

  // Fatal auth error detection
  assert.equal(isFatalAuthError({ code: 'TokenInvalid', message: 'Invalid token' }), true);
  assert.equal(isFatalAuthError({ status: 401, message: 'Unauthorized' }), true);
  assert.equal(isFatalAuthError({ status: 429, message: 'Rate limited' }), false);
});

test('EventProcessingQueue processes same-lane tasks sequentially and deduplicates replays', async () => {
  const { EventProcessingQueue } = require('../src/utils/eventQueue');
  const queue = new EventProcessingQueue({ dedupeTtlMs: 60_000, maxDedupeEntries: 100 });
  const order = [];

  await Promise.all([
    queue.enqueue('g1:u1', async () => {
      await new Promise(r => setTimeout(r, 15));
      order.push('first');
    }, { dedupeKey: 'msg:101' }),
    queue.enqueue('g1:u1', async () => {
      order.push('duplicate');
    }, { dedupeKey: 'msg:101' }),
    queue.enqueue('g1:u1', async () => {
      order.push('second');
    }, { dedupeKey: 'msg:102' })
  ]);

  assert.deepEqual(order, ['first', 'second']);
  const stats = queue.getStats();
  assert.equal(stats.processed, 2);
  assert.equal(stats.deduplicated, 1);
  assert.equal(stats.errors, 0);
  assert.equal(stats.pending, 0);
});

test('webServer.buildHealthStatus reports independent gateway, rest, database, eventQueue, and voice status', () => {
  const startWebServer = require('../src/utils/webServer');
  const health = startWebServer.buildHealthStatus(
    { isReady: () => false, ws: { status: 3, ping: -1 } },
    {
      lastDiscordError: 'REST HTTP 429',
      retryAfterRemainingSeconds: 120,
      invalidRequests10m: 1,
      rateLimited: true,
      gateway: { disconnectCount: 2, resumeCount: 1, lastReadyAt: '2026-12-08T14:00:00Z' },
      database: { connected: true, lastDbError: null },
      eventQueue: { pending: 0, processed: 42, deduplicated: 3, errors: 0 },
      voice: { activeSessions: 5, pausedByDisconnect: true }
    }
  );

  assert.equal(health.gateway.ready, false);
  assert.equal(health.gateway.disconnectCount, 2);
  assert.equal(health.rest.rateLimited, true);
  assert.equal(health.rest.retryAfterRemainingSeconds, 120);
  assert.equal(health.database.connected, true);
  assert.equal(health.eventQueue.processed, 42);
  assert.equal(health.eventQueue.deduplicated, 3);
  assert.equal(health.voice.pausedByDisconnect, true);
});

test('renderLeaderboardCard produces valid PNG buffers for Voice Active and Chat cards', async () => {
  const { formatVoiceLeaderboardCell } = require('../src/commands/stats/voiceleaderboard');
  const formatted = formatVoiceLeaderboardCell({
    voiceDuration: 39 * 60,
    voiceCamDuration: 36 * 60
  });
  assert.deepEqual(formatted, {
    valueText: 'Tổng: 39m',
    subValueText: 'Không cam: 3m • On cam: 36m'
  });

  const voicePng = await renderLeaderboardCard({
    title: 'BẢNG XẾP HẠNG VOICE ACTIVE',
    subtitle: 'Top 10 thành viên đàm thoại siêng năng nhất',
    valueColor: '#5b7bf9',
    rows: [
      {
        username: 'haetokarin',
        avatarUrl: null,
        ...formatVoiceLeaderboardCell({ voiceDuration: 54 * 3600 + 52 * 60, voiceCamDuration: 34 * 60 })
      },
      {
        username: 'clarkering_1711',
        avatarUrl: null,
        ...formatVoiceLeaderboardCell({ voiceDuration: 31 * 3600 + 55 * 60, voiceCamDuration: 0 })
      },
      {
        username: 'thientoxic',
        avatarUrl: null,
        ...formatted
      }
    ]
  });

  assert.equal(Buffer.isBuffer(voicePng), true);
  assert.equal(voicePng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');

  const emptyChatPng = await renderLeaderboardCard({
    title: 'CHIẾN THẦN CÀY CHAT',
    subtitle: 'Top 10 thành viên tương tác tích cực nhất',
    valueColor: '#2dd488',
    rows: []
  });
  assert.equal(emptyChatPng.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

const { computeCheckUserStats } = require('../src/commands/stats/checkuser');

test('computeCheckUserStats hides points as 0 when No Racing is assigned and restores 300p when removed', () => {
  const standings = calculateCompetitionStandings([
    { userId: 'u-300', username: 'UserA', messageCount: 50, voiceDuration: 18_000, voiceCamDuration: 3_600 }
  ]);

  // Normal state: shows 50 chat pts & 300m total (240m normal + 60m cam)
  const visible = computeCheckUserStats({
    targetUserId: 'u-300',
    timeframe: 'month',
    isExcluded: false,
    standings
  });
  assert.equal(visible.isExcluded, false);
  assert.equal(visible.chatPoints, 50);
  assert.equal(visible.voiceDuration, 18_000);
  assert.equal(visible.voiceNormalDuration, 14_400);
  assert.equal(visible.voiceCamDuration, 3_600);
  assert.equal(visible.voicePoints, 360);

  // Assigned No Racing -> temporarily shows 0 across chat & voice
  const paused = computeCheckUserStats({
    targetUserId: 'u-300',
    timeframe: 'month',
    isExcluded: true,
    standings
  });
  assert.equal(paused.isExcluded, true);
  assert.equal(paused.chatPoints, 0);
  assert.equal(paused.voiceDuration, 0);
  assert.equal(paused.voiceNormalDuration, 0);
  assert.equal(paused.voiceCamDuration, 0);
  assert.equal(paused.voicePoints, 0);

  // Removed No Racing -> restored to 300m total & 50 chat pts
  const restored = computeCheckUserStats({
    targetUserId: 'u-300',
    timeframe: 'month',
    isExcluded: false,
    standings
  });
  assert.equal(restored.voiceDuration, 18_000);
  assert.equal(restored.voiceNormalDuration, 14_400);
  assert.equal(restored.voiceCamDuration, 3_600);
  assert.equal(restored.chatPoints, 50);
});
