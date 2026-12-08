const DEFAULT_DEDUPE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_DEDUPE_ENTRIES = 10_000;

/**
 * Per-key sequential async queue with bounded event deduplication.
 * Prevents concurrent race conditions for the same user and drops duplicate
 * Discord Gateway replays (e.g., on RESUME) without dropping distinct events.
 */
class EventProcessingQueue {
  constructor({
    dedupeTtlMs = DEFAULT_DEDUPE_TTL_MS,
    maxDedupeEntries = DEFAULT_MAX_DEDUPE_ENTRIES
  } = {}) {
    this.dedupeTtlMs = dedupeTtlMs;
    this.maxDedupeEntries = maxDedupeEntries;
    this.lanes = new Map();
    this.seen = new Map();
    this.pending = 0;
    this.processed = 0;
    this.deduplicated = 0;
    this.errors = 0;
    this.lastProcessedAt = null;
    this.lastError = null;
  }

  pruneSeen(nowMs = Date.now()) {
    const cutoff = nowMs - this.dedupeTtlMs;
    for (const [key, seenAt] of this.seen.entries()) {
      if (seenAt <= cutoff) {
        this.seen.delete(key);
      } else {
        break; // Map preserves insertion order
      }
    }

    while (this.seen.size > this.maxDedupeEntries) {
      const oldestKey = this.seen.keys().next().value;
      if (oldestKey === undefined) break;
      this.seen.delete(oldestKey);
    }
  }

  isDuplicate(dedupeKey, nowMs = Date.now()) {
    if (!dedupeKey) return false;
    this.pruneSeen(nowMs);
    const seenAt = this.seen.get(dedupeKey);
    if (seenAt !== undefined && nowMs - seenAt < this.dedupeTtlMs) {
      return true;
    }
    return false;
  }

  markSeen(dedupeKey, nowMs = Date.now()) {
    if (!dedupeKey) return;
    if (this.seen.has(dedupeKey)) {
      this.seen.delete(dedupeKey);
    }
    this.seen.set(dedupeKey, nowMs);
    this.pruneSeen(nowMs);
  }

  /**
   * Enqueue an async task on `laneKey` so tasks with the same key execute strictly sequentially.
   * If `dedupeKey` was recently seen, skips execution and increments `deduplicated`.
   */
  enqueue(laneKey, taskFn, { dedupeKey = null } = {}) {
    const now = Date.now();
    if (dedupeKey) {
      if (this.isDuplicate(dedupeKey, now)) {
        this.deduplicated += 1;
        return Promise.resolve({ skipped: true, reason: 'duplicate' });
      }
      this.markSeen(dedupeKey, now);
    }

    const key = String(laneKey || 'global');
    const prev = this.lanes.get(key) || Promise.resolve();
    this.pending += 1;

    const current = prev
      .catch(() => {})
      .then(async () => {
        try {
          const result = await taskFn();
          this.processed += 1;
          this.lastProcessedAt = new Date().toISOString();
          return result;
        } catch (err) {
          this.errors += 1;
          this.lastError = err?.message || String(err);
          throw err;
        } finally {
          this.pending = Math.max(0, this.pending - 1);
          if (this.lanes.get(key) === current) {
            this.lanes.delete(key);
          }
        }
      });

    this.lanes.set(key, current);
    return current;
  }

  getStats() {
    return {
      pending: this.pending,
      activeLanes: this.lanes.size,
      processed: this.processed,
      deduplicated: this.deduplicated,
      errors: this.errors,
      lastProcessedAt: this.lastProcessedAt,
      lastError: this.lastError
    };
  }

  reset() {
    this.lanes.clear();
    this.seen.clear();
    this.pending = 0;
    this.processed = 0;
    this.deduplicated = 0;
    this.errors = 0;
    this.lastProcessedAt = null;
    this.lastError = null;
  }
}

const defaultEventQueue = new EventProcessingQueue();

module.exports = {
  EventProcessingQueue,
  defaultEventQueue
};
