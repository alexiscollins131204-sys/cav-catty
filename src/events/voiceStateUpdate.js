const { handleVoiceTransition } = require('../utils/voiceTracker');

module.exports = {
  name: 'voiceStateUpdate',

  async execute(oldState, newState) {
    await handleVoiceTransition(newState);
  }
};
