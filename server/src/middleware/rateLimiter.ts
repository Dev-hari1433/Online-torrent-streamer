import rateLimit from 'express-rate-limit';

/**
 * Standard API rate limiter.
 * Limits general requests.
 */
export const generalLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  // The player reports state every second on top of regular polling, and
  // several viewers can share one address behind NAT.
  max: 900, // limit each IP to 900 requests per windowMs
  message: {
    error: 'Too many requests from this IP, please try again after 1 minute.',
  },
  standardHeaders: true, // Return rate limit info in the `RateLimit-*` headers
  legacyHeaders: false, // Disable the `X-RateLimit-*` headers
});

/**
 * Stricter rate limiter for torrent addition and uploading.
 */
export const createTorrentLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 15, // limit each IP to 15 torrent additions per minute
  message: {
    error: 'Too many torrent creation attempts. Please try again after 1 minute.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
