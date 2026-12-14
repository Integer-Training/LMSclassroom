import {
  DEFAULT_MAX_REQUESTS,
  DEFAULT_WINDOW_MS,
  ERROR_MESSAGES,
  RATE_LIMIT_KEY_PREFIX
} from '@api/constants/rate-limiter';

import { redis, type RedisClient } from '@cio/core/utils/redis/redis';

export class RedisRateLimiter {
  private redis: RedisClient;
  private windowMs: number;
  private maxRequests: number;

  constructor(redis: RedisClient, windowMs: number = DEFAULT_WINDOW_MS, maxRequests: number = DEFAULT_MAX_REQUESTS) {
    this.redis = redis;
    this.windowMs = windowMs;
    this.maxRequests = maxRequests;
  }

  async isAllowed(key: string): Promise<{ allowed: boolean; remaining: number; resetTime: number; member: string }> {
    const now = Date.now();
    const windowStart = now - this.windowMs;
    const keyWithPrefix = `${RATE_LIMIT_KEY_PREFIX}${key}`;

    // Use Redis multi (transaction) for atomic operations
    const multi = this.redis.multi();

    // Remove expired entries
    multi.zRemRangeByScore(keyWithPrefix, '-inf', windowStart);

    // Count current requests in window
    multi.zCard(keyWithPrefix);

    // Add current request
    const member = `${now}-${Math.random()}`;
    multi.zAdd(keyWithPrefix, { score: now, value: member });

    // Set expiration for the key
    multi.expire(keyWithPrefix, Math.ceil(this.windowMs / 1000));

    const results = await multi.exec();

    if (!results || results.some((result) => result === null)) {
      throw new Error(ERROR_MESSAGES.REDIS_PIPELINE_FAILED);
    }

    // results[0] is zRemRangeByScore result (number of removed elements)
    // results[1] is zCard result (current count before adding new request)
    const currentCount = results[1] as number;
    const remaining = Math.max(0, this.maxRequests - currentCount - 1);
    const resetTime = now + this.windowMs;

    return {
      allowed: currentCount < this.maxRequests,
      remaining,
      resetTime,
      member
    };
  }

  /** Remove one counted request (used to not count successful requests). */
  async refund(key: string, member: string): Promise<void> {
    await this.redis.zRem(`${RATE_LIMIT_KEY_PREFIX}${key}`, member);
  }

  async reset(key: string): Promise<void> {
    const keyWithPrefix = `${RATE_LIMIT_KEY_PREFIX}${key}`;
    await this.redis.del(keyWithPrefix);
  }
}

export const rateLimiter = new RedisRateLimiter(redis);
