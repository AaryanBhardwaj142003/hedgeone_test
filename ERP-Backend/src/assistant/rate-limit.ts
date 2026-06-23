const windowMs = 60 * 60 * 1000
const maxPerWindow = Number(process.env.ASSISTANT_RATE_LIMIT_PER_HOUR) || 20

const buckets = new Map<string, { count: number; resetAt: number }>()

export function checkRateLimit(userId: string): { ok: true } | { ok: false; retryAfterSec: number } {
  const now = Date.now()
  let bucket = buckets.get(userId)
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs }
    buckets.set(userId, bucket)
  }
  if (bucket.count >= maxPerWindow) {
    return { ok: false, retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000) }
  }
  bucket.count += 1
  return { ok: true }
}
