/**
 * File intent:
 * Redis side of idempotency, so a retry that reaches a different API instance
 * still replays the first response. Redis problems never block a request.
 */
import { sharedRedisClient } from "@repo/redis-sync";

export type SharedStore = {
  setIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
};

const COMMAND_TIMEOUT_MS = 500;
const KEY_PREFIX = "http:idempotency:";

// The shared client queues commands while disconnected, so bound each wait.
async function bounded<T>(command: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Redis command timed out")),
      COMMAND_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([command, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export const redisStore: SharedStore = {
  async setIfAbsent(key, value, ttlMs) {
    const result = await bounded(
      sharedRedisClient.set(KEY_PREFIX + key, value, "PX", ttlMs, "NX"),
    );
    return result === "OK";
  },
  get: (key) => bounded(sharedRedisClient.get(KEY_PREFIX + key)),
  async set(key, value, ttlMs) {
    await bounded(sharedRedisClient.set(KEY_PREFIX + key, value, "PX", ttlMs));
  },
  async delete(key) {
    await bounded(sharedRedisClient.del(KEY_PREFIX + key));
  },
};
