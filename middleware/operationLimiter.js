const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;

function createOperationLimiter(limit, windowMs = 15 * 60 * 1000) {
  return rateLimit({
    windowMs,
    limit,
    keyGenerator(req) {
      const user = req.session && req.session.user;
      return user ? `user:${user.id}` : ipKeyGenerator(req.ip);
    },
    standardHeaders: true,
    legacyHeaders: false,
    handler(req, res) {
      res.status(429).render('error', {
        title: 'Request limit reached',
        message: 'Too many requests were made. Wait for the limit to reset, then try again.',
        statusCode: 429,
        returnPath: req.path === '/uploads' ? '/uploads' : null
      });
    }
  });
}

module.exports = { createOperationLimiter };
