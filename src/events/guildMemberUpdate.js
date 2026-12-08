const { handleVoiceTransition } = require('../utils/voiceTracker');
const { invalidateMemberCache } = require('../utils/roleHelper');

module.exports = {
  name: 'guildMemberUpdate',

  async execute(oldMember, newMember) {
    if (newMember.user?.bot) return;

    // Chỉ xử lý khi danh sách role thay đổi
    const oldRoles = oldMember.roles?.cache;
    const newRoles = newMember.roles?.cache;
    if (oldRoles && newRoles && oldRoles.size === newRoles.size) {
      let same = true;
      for (const id of newRoles.keys()) {
        if (!oldRoles.has(id)) {
          same = false;
          break;
        }
      }
      if (same) return;
    }

    invalidateMemberCache(newMember.guild?.id, newMember.id);

    const voiceState = newMember.voice;
    if (voiceState && voiceState.channelId) {
      await handleVoiceTransition(voiceState);
    }
  }
};
