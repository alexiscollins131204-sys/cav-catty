const { handleVoiceTransition } = require('../utils/voiceTracker');
const { defaultEventQueue } = require('../utils/eventQueue');

module.exports = {
  name: 'voiceStateUpdate',

  async execute(oldState, newState) {
    if (!newState?.guild?.id || !newState?.id) return;
    const laneKey = `${newState.guild.id}:${newState.id}`;
    await defaultEventQueue.enqueue(laneKey, () => handleVoiceTransition(newState));
  }
};
