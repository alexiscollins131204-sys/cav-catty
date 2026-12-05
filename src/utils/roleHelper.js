const { EXCLUDED_ROLE_IDS, LEADERBOARD_ALLOWED_ROLE_IDS } = require('../config/competition');

const LEADERBOARD_ONLY_COMMANDS = new Set(['textleaderboard', 'voiceleaderboard']);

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
 * Resolve a GuildMember safely (REST single-member fetch when force=true, else cache first).
 * Returns null if the user left the guild or cannot be fetched.
 *
 * @param {import('discord.js').Guild} guild
 * @param {string} userId
 * @param {{ force?: boolean }} [options]
 */
async function resolveGuildMember(guild, userId, { force = false } = {}) {
  if (!guild || !userId) return null;
  const cached = guild.members?.cache?.get(userId) || null;
  if (!force && cached) return cached;

  try {
    return await guild.members.fetch({ user: userId, force });
  } catch {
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
  if (!guild || !entries || entries.length === 0 || !excludedRoleIds || excludedRoleIds.size === 0) {
    return entries;
  }

  const kept = [];
  const concurrency = 5;

  for (let i = 0; i < entries.length; i += concurrency) {
    const chunk = entries.slice(i, i + concurrency);
    const resolved = await Promise.all(
      chunk.map(async entry => {
        const member = await resolveGuildMember(guild, entry.userId, { force: forceRefresh });
        return { entry, excluded: hasExcludedRole(member, excludedRoleIds) };
      })
    );
    for (const item of resolved) {
      if (!item.excluded) {
        kept.push(item.entry);
      }
    }
  }

  return kept;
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

  const callerMember =
    (interaction.member?.roles?.highest ? interaction.member : null) ||
    (await resolveGuildMember(interaction.guild, interaction.user.id, { force: true }));

  if (!botMember || !callerMember) {
    return { allowed: false, reason: 'unresolved' };
  }

  const botHighest = botMember.roles.highest;
  const callerHighest = callerMember.roles.highest;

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
  const roleGuard = await hasHigherRoleThanBot(interaction);
  if (roleGuard.allowed) {
    return { allowed: true, reason: 'higher_role' };
  }

  if (
    interaction?.guild &&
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
  filterExcludedRoleEntries,
  hasHigherRoleThanBot,
  checkCommandAccess
};
