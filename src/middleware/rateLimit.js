const buckets = new Map();

export function fixedWindowRateLimit({ windowMs, limit, message }) {
    return (req, res, next) => {
        const now = Date.now();
        const key = `${req.ip || req.socket?.remoteAddress || 'unknown'}:${req.baseUrl}${req.path}`;
        let bucket = buckets.get(key);
        if (!bucket || bucket.resetAt <= now) {
            bucket = { count: 0, resetAt: now + windowMs };
            buckets.set(key, bucket);
        }
        bucket.count += 1;
        res.setHeader('RateLimit-Limit', String(limit));
        res.setHeader(
            'RateLimit-Remaining',
            String(Math.max(0, limit - bucket.count))
        );
        res.setHeader(
            'RateLimit-Reset',
            String(Math.ceil(bucket.resetAt / 1000))
        );
        if (bucket.count > limit) {
            return res.status(429).json({ message });
        }
        return next();
    };
}

export function resetRateLimitsForTests() {
    buckets.clear();
}
