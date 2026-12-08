const { EXCLUDED_ROLE_IDS, LEADERBOARD_ALLOWED_ROLE_IDS } = require('../config/competition');

const LEADERBOARD_ONLY_COMMANDS = new Set(['textleaderboard', 'voiceleaderboard']);
const ROLE_REFRESH_TTL_MS = 60 * 1000;
const MISSING_MEMBER_TTL_MS = 5 * 60 * 1000;

const memberRefreshState = new Map();

function invalidateMemberCache(guildId, userId) {
  if (!guildId || !userId) return;
  memberRefreshState.delete(`${guildId}:${userId}`);
}

function clearMemberRoleCache() {
  memberRefreshState.clear();
}

/**
 * Check whether a GuildMember (or member-like object) holds any role in `roleIds`.
 *
 * @param {import('discord.js').GuildMember | { roles?: any } | null | undefined} member
 * @param {Set<string>} roleIds
 */
function hasAnyRole(member, roleIds) {
  if (!member || !roleIds || roleIds.size === 0) return false;

  const cache = member.roles?.cache;
  if (cache && typeof cache.has === 'function') {
    for (const roleId of roleIds) {
      if (cache.has(roleId)) return true;
    }
    return false;
  }

  const rawRoles = Array.isArray(member.roles) ? member.roles : member._roles;
  if (Array.isArray(rawRoles)) {
    return rawRoles.some(roleId => roleIds.has(roleId));
  }

  return false;
}

/**
 * Check whether a GuildMember (or member-like object) holds any excluded ("No Racing") role.
 *
 * @param {import('discord.js').GuildMember | { roles?: any } | null | undefined} member
 * @param {Set<string>} [excludedRoleIds=EXCLUDED_ROLE_IDS]
 */
function hasExcludedRole(member, excludedRoleIds = EXCLUDED_ROLE_IDS) {
  return hasAnyRole(member, excludedRoleIds);
}

/**
 * Resolve a GuildMember safely with short TTL caching to prevent Discord REST 429 spam.
 * Returns null if the user left the guild or cannot be fetched.
 *
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {{ force?: boolean, bypassCache?: boolean }} [options]
 */
async function resolveGuildMember(guild, userId, { force = false, bypassCache = false } = {}) {
  if (!guild || !userId) return null;
  const cached = guild.members?.cache?.get(userId) || null;
  if (!force && cached) return cached;

  const cacheKey = `${guild.id || 'guild'}:${userId}`;
  const state = memberRefreshState.get(cacheKey);
  const now = Date.now();

  if (!bypassCache && state) {
    if (state.missing && now - state.fetchedAt < MISSING_MEMBER_TTL_MS) {
      return null;
    }
    if (!state.missing && cached && now - state.fetchedAt < ROLE_REFRESH_TTL_MS) {
      return cached;
    }
  }

  try {
    const member = await guild.members.fetch({ user: userId, force });
    memberRefreshState.set(cacheKey, { fetchedAt: now, missing: false });
    return member;
  } catch (err) {
    if (err?.code === 10007 || err?.status === 404) {
      memberRefreshState.set(cacheKey, { fetchedAt: now, missing: true });
      return null;
    }
    return cached;
  }
}

/**
 * Filter out entries whose current guild member holds an excluded role.
 *
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {Array<{ userId: string }>} entries
 * @param {{ excludedRoleIds?: Set<string>, forceRefresh?: boolean }} [options]
 */
async function filterExcludedRoleEntries(
  guild,
  entries,
  { excludedRoleIds = EXCLUDED_ROLE_IDS, forceRefresh = false } = {}
) {
  return takeTopNonExcluded(guild, entries, entries?.length || 0, {
    excludedRoleIds,
    forceRefresh
  });
}

/**
 * Walk a pre-sorted list of entries and return up to `limit` entries that do NOT hold an excluded role.
 * Stops fetching Discord members as soon as `limit` entries are found (prevents N*REST latency & 429).
 *
 * @param {import('discord.js').Guild | null | undefined} guild
 * @param {Array<{ userId: string }>} sortedEntries
 * @param {number} limit
 * @param {{ excludedRoleIds?: Set<string>, forceRefresh?: boolean }} [options]
 */
async function takeTopNonExcluded(
  guild,
  sortedEntries,
  limit = 10,
  { excludedRoleIds = EXCLUDED_ROLE_IDS, forceRefresh = false } = {}
) {
  if (!sortedEntries || sortedEntries.length === 0 || limit <= 0) {
    return [];
  }
  if (!guild || !excludedRoleIds || excludedRoleIds.size === 0) {
    return sortedEntries.slice(0, limit);
  }

  const kept = [];
  const concurrency = 5;

  for (let i = 0; i < sortedEntries.length && kept.length < limit; i += concurrency) {
    const chunk = sortedEntries.slice(i, i + concurrency);
    const resolved = await Promise.all(
      chunk.map(async entry => {
        const member = await resolveGuildMember(guild, entry.userId, { force: forceRefresh });
        return { entry, excluded: hasExcludedRole(member, excludedRoleIds) };
      })
    );
    for (const item of resolved) {
      if (!item.excluded) {
        kept.push(item.entry);
        if (kept.length >= limit) break;
      }
    }
  }

  return kept;
}

function getHighestRoleFromMember(guild, member) {
  if (!member) return null;
  if (member.roles?.highest) return member.roles.highest;

  const rawRoles = Array.isArray(member.roles) ? member.roles : member._roles;
  const roleCache = guild?.roles?.cache;
  if (Array.isArray(rawRoles) && roleCache && typeof roleCache.get === 'function') {
    let highest = roleCache.get(guild.id) || { id: guild.id, name: '@everyone', position: 0 };
    for (const roleId of rawRoles) {
      const role = roleCache.get(roleId);
      if (role && role.position > highest.position) {
        highest = role;
      }
    }
    return highest;
  }

  return null;
}

/**
 * Check whether the invoking member holds a role strictly higher in hierarchy
 * than the bot's highest role in the guild (prevents spam by regular members).
 *
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 */
async function hasHigherRoleThanBot(interaction) {
  if (!interaction?.guild) {
    return { allowed: false, reason: 'dm' };
  }

  if (interaction.user?.id && interaction.user.id === interaction.guild.ownerId) {
    return { allowed: true };
  }

  const botMember =
    interaction.guild.members?.me ||
    (await interaction.guild.members?.fetchMe?.().catch(() => null));

  let callerHighest = getHighestRoleFromMember(interaction.guild, interaction.member);
  if (!callerHighest) {
    const fetchedMember = await resolveGuildMember(interaction.guild, interaction.user.id, { force: true });
    callerHighest = getHighestRoleFromMember(interaction.guild, fetchedMember);
  }

  if (!botMember || !callerHighest) {
    return { allowed: false, reason: 'unresolved' };
  }

  const botHighest = botMember.roles.highest;

  if (callerHighest.position > botHighest.position) {
    return { allowed: true };
  }

  return {
    allowed: false,
    reason: 'role_too_low',
    botRoleName: botHighest.name,
    botRoleId: botHighest.id,
    botPosition: botHighest.position,
    callerPosition: callerHighest.position
  };
}

/**
 * Determine command access:
 * - Guild owner or role strictly higher than bot's highest role: all commands allowed.
 * - Members holding a role in `leaderboardRoleIds`: allowed ONLY for /textleaderboard and /voiceleaderboard.
 *
 * @param {import('discord.js').ChatInputCommandInteraction} interaction
 * @param {{ leaderboardRoleIds?: Set<string> }} [options]
 */
async function checkCommandAccess(
  interaction,
  { leaderboardRoleIds = LEADERBOARD_ALLOWED_ROLE_IDS } = {}
) {
  if (!interaction?.guild) {
    return { allowed: false, reason: 'dm' };
  }

  // Fast-path synchronous check for leaderboard roles so deferReply runs well within Discord's 3s limit
  if (
    LEADERBOARD_ONLY_COMMANDS.has(interaction.commandName) &&
    leaderboardRoleIds?.size > 0 &&
    hasAnyRole(interaction.member, leaderboardRoleIds)
  ) {
    return { allowed: true, reason: 'leaderboard_role' };
  }

  const roleGuard = await hasHigherRoleThanBot(interaction);
  if (roleGuard.allowed) {
    return { allowed: true, reason: 'higher_role' };
  }

  if (
    LEADERBOARD_ONLY_COMMANDS.has(interaction.commandName) &&
    leaderboardRoleIds?.size > 0
  ) {
    const callerMember =
      (interaction.member?.roles ? interaction.member : null) ||
      (await resolveGuildMember(interaction.guild, interaction.user?.id, { force: true }));

    if (hasAnyRole(callerMember, leaderboardRoleIds)) {
      return { allowed: true, reason: 'leaderboard_role' };
    }
  }

  return roleGuard;
}

module.exports = {
  LEADERBOARD_ONLY_COMMANDS,
  hasAnyRole,
  hasExcludedRole,
  resolveGuildMember,
  invalidateMemberCache,
  clearMemberRoleCache,
  filterExcludedRoleEntries,
  takeTopNonExcluded,
  hasHigherRoleThanBot,
  checkCommandAccess
};
