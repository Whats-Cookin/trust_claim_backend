import { Request, Response, NextFunction } from 'express';

interface Window {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Window>();

// The process is single (PM2 fork mode), so an in-memory window is the whole
// picture. Sweep on write so an idle key never outlives its window.
function sweep(now: number) {
  for (const [key, w] of buckets) if (w.resetAt <= now) buckets.delete(key);
}

/**
 * The caller's address. nginx sets X-Real-IP to the peer it saw. When that peer
 * is the public front proxy, the front proxy's X-Forwarded-For entry names the
 * real client; any other peer is a LAN VM and is the client itself, so a header
 * it sends can't choose its bucket.
 */
export function clientIp(req: Request): string {
  const peer = (req.headers['x-real-ip'] as string | undefined)?.trim() || req.socket.remoteAddress || 'unknown';
  if (peer === (process.env.FRONT_PROXY_IP || '10.0.0.1')) {
    const xff = (req.headers['x-forwarded-for'] as string | undefined)?.split(',').map((v) => v.trim()).filter(Boolean) || [];
    // nginx appended the front proxy last; the entry before it is what the front proxy saw.
    const fromProxy = xff.length >= 2 ? xff[xff.length - 2] : xff[0];
    return fromProxy || peer;
  }
  return peer;
}

/** Counts one call under `key`. The seconds to wait when there are too many, or null. */
export function overLimit(key: string, max: number, windowMs: number): number | null {
  const now = Date.now();
  if (buckets.size > 10000) sweep(now);
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return null;
  }
  if (existing.count >= max) return Math.ceil((existing.resetAt - now) / 1000);
  existing.count += 1;
  return null;
}

/**
 * Cheap per-IP limiter for the routes a stranger can reach without a login.
 * Not a defence against a determined attacker with many addresses — it keeps a
 * single caller from enumerating tokens or filling the table.
 */
export function rateLimit(opts: {
  name: string;
  max: number;
  windowMs: number;
  key?: (req: Request) => string;
  /** Send HTML instead of JSON: this route is a page, not an API call. */
  html?: boolean;
}) {
  return (req: Request, res: Response, next: NextFunction) => {
    const seconds = overLimit(`${opts.name}:${opts.key ? opts.key(req) : clientIp(req)}`, opts.max, opts.windowMs);
    if (seconds !== null) {
      res.set('Retry-After', String(seconds));
      if (opts.html) {
        return res
          .status(429)
          .type('html')
          .send(
            `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">` +
              `<div style="max-width:420px;margin:15vh auto;padding:0 22px;font:16px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1B2430">` +
              `<h1 style="font-size:22px;font-weight:600;margin:0 0 8px">One moment</h1>` +
              `<p style="color:#6B7684;margin:0">This link has been opened a lot in the last few minutes. Try again shortly.</p>` +
              `</div>`
          );
      }
      return res.status(429).json({ error: 'Too many requests, please wait a moment' });
    }
    return next();
  };
}
