const {
  CHAT_SPAM_THRESHOLD,
  CHAT_SPAM_WINDOW_MS
} = require('../config/competition');

class ChatAntiSpam {
  /**
   * Sliding window rate limit.
   * At most `threshold` messages (default 4) earn a point inside any `windowMs` (default 10s).
   * Extra messages in that window are ignored and do not extend the window.
   *
   * @param {object} [options]
   * @param {number} [options.threshold]
   * @param {number} [options.windowMs]
   */
  constructor(options = {}) {
    this.threshold = options.threshold ?? CHAT_SPAM_THRESHOLD;
    this.windowMs = options.windowMs ?? CHAT_SPAM_WINDOW_MS;
    this.users = new Map();
    this.checkCount = 0;
  }

  /**
   * @param {string} guildId
   * @param {string} userId
   * @param {number} [nowMs=Date.now()]
   * @returns {{ allowed: boolean, reason?: string, remainingCooldownMs?: number }}
   */
  checkAndRecord(guildId, userId, nowMs = Date.now()) {
    const key = `${guildId}:${userId}`;
    let entry = this.users.get(key);
    if (!entry) {
      entry = { timestamps: [], lastSeen: nowMs };
      this.users.set(key, entry);
    }

    entry.lastSeen = nowMs;

    const cutoff = nowMs - this.windowMs;
    entry.timestamps = entry.timestamps.filter(ts => ts > cutoff);

    if (entry.timestamps.length >= this.threshold) {
      const oldest = entry.timestamps[0];
      return {
        allowed: false,
        reason: 'rate_limit',
        remainingCooldownMs: Math.max(0, oldest + this.windowMs - nowMs)
      };
    }

    entry.timestamps.push(nowMs);

    this.checkCount += 1;
    if (this.checkCount % 500 === 0) {
      this.prune(nowMs);
    }

    return { allowed: true };
  }

  prune(nowMs = Date.now()) {
    const staleAfter = this.windowMs * 6;
    for (const [key, entry] of this.users.entries()) {
      if (nowMs - entry.lastSeen > staleAfter) {
        this.users.delete(key);
      }
    }
  }

  reset() {
    this.users.clear();
    this.checkCount = 0;
  }
}

const defaultChatAntiSpam = new ChatAntiSpam();

module.exports = {
  ChatAntiSpam,
  defaultChatAntiSpam
};
