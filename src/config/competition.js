const ANNOUNCE_HOUR = Number.parseInt(process.env.ANNOUNCE_HOUR || '23', 10);
const ANNOUNCE_MINUTE = Number.parseInt(process.env.ANNOUNCE_MINUTE || '59', 10);

function parseIdList(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map(id => id.trim())
    .filter(Boolean);
}

const DEFAULT_EXCLUDED_ROLE_IDS = '1578425612467707956';
const DEFAULT_IGNORED_TEXT_CHANNEL_IDS = '1307136276658520114,1307136198929809509';
const DEFAULT_LEADERBOARD_ALLOWED_ROLE_IDS = '1252662774174318696';

const rawExcludedRoles = (process.env.EXCLUDED_ROLE_IDS || '').trim() || DEFAULT_EXCLUDED_ROLE_IDS;
const rawIgnoredTextChannels = (process.env.IGNORED_TEXT_CHANNEL_IDS || '').trim() || DEFAULT_IGNORED_TEXT_CHANNEL_IDS;
const rawLeaderboardAllowedRoles = (process.env.LEADERBOARD_ALLOWED_ROLE_IDS || '').trim() || DEFAULT_LEADERBOARD_ALLOWED_ROLE_IDS;

module.exports = {
  BOT_NAME: 'CAV Catty',
  TIMEZONE: process.env.TIMEZONE || 'Asia/Ho_Chi_Minh',
  ANNOUNCE_CHANNEL_ID: process.env.ANNOUNCE_CHANNEL_ID || '',
  ANNOUNCE_HOUR: Number.isNaN(ANNOUNCE_HOUR) ? 23 : ANNOUNCE_HOUR,
  ANNOUNCE_MINUTE: Number.isNaN(ANNOUNCE_MINUTE) ? 59 : ANNOUNCE_MINUTE,

  // Chat rule: 1 valid message = 1 pt; rate-limit max 4 messages within 10s
  CHAT_SPAM_THRESHOLD: Number.parseInt(process.env.CHAT_SPAM_THRESHOLD || '4', 10),
  CHAT_SPAM_WINDOW_MS: Number.parseInt(process.env.CHAT_SPAM_WINDOW_SECONDS || '10', 10) * 1000,
  CHAT_SPAM_COOLDOWN_MS: Number.parseInt(process.env.CHAT_SPAM_COOLDOWN_SECONDS || '10', 10) * 1000,

  // Voice rule: 1 min (unmuted + undeafened) = 1 pt; camera ON = x2
  VOICE_POINTS_PER_MINUTE: 1,
  VOICE_CAM_MULTIPLIER: 2,
  VOICE_SYNC_INTERVAL_MS: 30 * 1000,

  // Final race points for Top 1, Top 2, Top 3
  FINAL_RACE_POINTS: [5, 3, 1],

  // Monthly prizes displayed in announcement
  PRIZES: [
    process.env.PRIZE_TOP1 || '200.000',
    process.env.PRIZE_TOP2 || '90.000',
    process.env.PRIZE_TOP3 || '40.000'
  ],

  IGNORED_TEXT_CHANNEL_IDS: new Set(parseIdList(rawIgnoredTextChannels)),
  IGNORED_VOICE_CHANNEL_IDS: new Set(parseIdList(process.env.IGNORED_VOICE_CHANNEL_IDS)),
  EXCLUDED_ROLE_IDS: new Set(parseIdList(rawExcludedRoles)),
  LEADERBOARD_ALLOWED_ROLE_IDS: new Set(parseIdList(rawLeaderboardAllowedRoles))
};
