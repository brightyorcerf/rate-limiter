'use strict';

/**
 * Demo API server.
 *
 *   npm start                          # in-memory, single process
 *   PORT=4000 npm start
 *   npm run start:redis                # Redis-backed, shared across servers
 *   PORT=3001 npm run start:redis      # second instance, same limits
 *
 * With the in-memory store this is single-process only: two instances have two
 * independent sets of buckets. With `STORE=redis` every instance pointed at the
 * same Redis shares one bucket per (scope, identifier), so limits hold across
 * the fleet.
 *
 * Environment:
 *   PORT
 *   STORE=redis     - use Redis instead of the in-process store
 *   REDIS_URL | REDIS_HOST + REDIS_PORT, REDIS_PASSWORD, REDIS_KEY_PREFIX
 *   ADMIN_TOKEN     - required to expose the admin endpoints (>= 16 chars)
 *   FAIL_OPEN=0     - reject instead of allowing when Redis is unusable
 *   REQUIRE_REDIS=1 - refuse to start unless Redis is reachable
 *   API_KEYS        - comma-separated list of recognised keys
 *   LOG_CLIENT_IPS=1
 */

const express = require('express');
const rateLimiter = require('../middleware/rateLimiter');
const {
  createAdminAuth,
  createRequestLogger,
  installShutdownHandlers,
  secretsMatch
} = require('./shared');
const { normalizeIdentifier } = require('../internal/identity');

const PORT = Number(process.env.PORT ?? 3000);
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
const USE_REDIS = process.env.STORE === 'redis';

// Required lazily so the in-memory demo never pulls `redis` into the graph.
const redisStore = USE_REDIS
  ? new (require('../storage/redisStore'))({
      url: process.env.REDIS_URL,
      host: process.env.REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.REDIS_PORT ?? 6379),
      password: process.env.REDIS_PASSWORD,
      keyPrefix: process.env.REDIS_KEY_PREFIX ?? 'ratelimit:',
      // Explicit, not incidental: allow traffic through during a Redis outage
      // (default) or protect the upstream and reject it (FAIL_OPEN=0).
      failOpen: process.env.FAIL_OPEN !== '0'
    })
  : null;

const backend = USE_REDIS ? 'redis' : 'memory';
/** Every limiter below takes this, so one env var swaps the whole demo. */
const store = () => redisStore ?? rateLimiter.getSharedMemoryStore();

const app = express();

// If this demo ever runs behind a proxy, this is the line to change - and the
// proxy must overwrite X-Forwarded-For rather than append to a client value.
// app.set('trust proxy', 1);

app.use(createRequestLogger({ logClientIps: process.env.LOG_CLIENT_IPS === '1' }));

/**
 * Aggregate safety net, mounted before every route so it actually applies.
 * Registered below the routes it would only ever run on 404s.
 *
 * It is deliberately looser than the per-route limits: a request that passes
 * through two limiters spends a token in each, so the effective limit is the
 * stricter of the two. A 60/min net would silently cap the 120/min endpoint.
 */
app.use(
  rateLimiter({
    requestsPerMinute: 300,
    scope: 'global',
    store: store(),
    message: 'Global rate limit exceeded. Slow down!'
  })
);

// Body parsing sits after the limiter: parsing bodies for requests we are about
// to reject is work an attacker gets for free.
app.use(express.json({ limit: '100kb' }));

/**
 * Relaxed public endpoint: 120 req/min sustained, 100 burst.
 */
app.get(
  '/api/public',
  rateLimiter({ requestsPerMinute: 120, capacity: 100, scope: 'public', store: store() }),
  (req, res) => {
    res.json({
      message: 'Public endpoint - 120 requests/min, burst 100',
      backend,
      timestamp: new Date().toISOString()
    });
  }
);

/**
 * Strict endpoint for expensive work: 5 req/min, no burst above 5.
 */
app.get(
  '/api/expensive',
  rateLimiter({
    requestsPerMinute: 5,
    capacity: 5,
    scope: 'expensive',
    store: store(),
    message: 'This endpoint is expensive. You can only call it 5 times per minute.'
  }),
  (req, res) => {
    res.json({
      message: 'Expensive operation completed',
      note: USE_REDIS
        ? 'Rate limit shared across all servers via Redis'
        : 'This endpoint allows only 5 requests per minute',
      server: process.env.SERVER_ID ?? 'primary',
      timestamp: new Date().toISOString()
    });
  }
);

/**
 * Rate limiting by API key.
 *
 * The header is client-controlled, so a fabricated key is a fresh bucket. In a
 * real service the key must be validated against a registry before it is used
 * as an identity; here we fall back to the IP for unknown keys so rotation
 * cannot mint unlimited allowances.
 */
const KNOWN_API_KEYS = new Set(
  (process.env.API_KEYS ?? 'demo-key-1,demo-key-2').split(',').filter(Boolean)
);

app.get(
  '/api/with-key',
  rateLimiter({
    requestsPerMinute: 10,
    scope: 'api-key',
    store: store(),
    identifier: (req) => {
      const presented = req.headers['x-api-key'];
      if (typeof presented === 'string' && KNOWN_API_KEYS.has(presented)) {
        return `key:${presented}`;
      }
      return req.ip;
    },
    message: 'API key rate limit exceeded'
  }),
  (req, res) => {
    const presented = req.headers['x-api-key'];
    const recognised = typeof presented === 'string' && KNOWN_API_KEYS.has(presented);
    res.json({
      message: 'Rate limited by API key',
      recognisedKey: recognised,
      note: recognised
        ? '10 requests per minute for this key'
        : 'Unrecognised key - limited by IP instead',
      timestamp: new Date().toISOString()
    });
  }
);

/**
 * Custom rejection payload: 3 login attempts per minute.
 */
app.post(
  '/api/login',
  rateLimiter({
    requestsPerMinute: 3,
    capacity: 3,
    scope: 'login',
    store: store(),
    handler: (req, res) => {
      res.status(429).json({
        error: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many login attempts. Please wait before trying again.',
        timestamp: new Date().toISOString()
      });
    }
  }),
  (req, res) => {
    res.json({
      message: 'Login endpoint reached (this demo does not authenticate)',
      note: 'This endpoint allows only 3 attempts per minute'
    });
  }
);

/**
 * Conditional bypass.
 *
 * The bypass exists only when ADMIN_TOKEN is set in the environment; the old
 * hard-coded token was a documented rate limit bypass committed to the repo.
 */
app.get(
  '/api/admin',
  rateLimiter({
    requestsPerMinute: 10,
    scope: 'admin',
    store: store(),
    skip: (req) => {
      const presented = req.headers['x-admin-token'];
      return (
        Boolean(ADMIN_TOKEN) && typeof presented === 'string' && secretsMatch(presented, ADMIN_TOKEN)
      );
    }
  }),
  (req, res) => {
    res.json({
      message: 'Admin endpoint',
      note: ADMIN_TOKEN
        ? 'Send X-Admin-Token to bypass the limit'
        : 'ADMIN_TOKEN is not configured, so no bypass is available',
      timestamp: new Date().toISOString()
    });
  }
);

/**
 * Admin surface.
 *
 * Mounted only when ADMIN_TOKEN is configured. `reset` clears a client's limit
 * and `stats` enumerates buckets, so unauthenticated access to either defeats
 * the limiter. Neither ever returns an identifier - they are API keys in the
 * configuration above.
 */
const adminAuth = createAdminAuth(ADMIN_TOKEN);
if (adminAuth) {
  app.get('/api/admin/stats', adminAuth, async (req, res, next) => {
    try {
      res.json({ ...(await store().getStats()), timestamp: new Date().toISOString() });
    } catch (err) {
      next(err);
    }
  });

  app.post('/api/admin/reset/:identifier', adminAuth, async (req, res, next) => {
    try {
      const removed = await store().reset(
        req.params.identifier,
        req.query.scope ? { scope: req.query.scope } : {}
      );
      res.json({ removed, scope: req.query.scope ?? 'all', timestamp: new Date().toISOString() });
    } catch (err) {
      next(err);
    }
  });

  if (USE_REDIS) {
    app.get('/api/admin/bucket/:identifier', adminAuth, async (req, res, next) => {
      try {
        const state = await redisStore.getBucketState(req.params.identifier, {
          scope: req.query.scope ?? 'expensive'
        });
        res.json({ state, timestamp: new Date().toISOString() });
      } catch (err) {
        next(err);
      }
    });
  }
}

/**
 * Readiness that actually checks the dependency, so a load balancer can route
 * around an instance whose Redis is unreachable.
 */
app.get('/health', async (req, res) => {
  if (!USE_REDIS) {
    return res.json({ status: 'ok', backend, uptimeSeconds: Math.floor(process.uptime()) });
  }

  const redis = await redisStore.ping();
  res.status(redis.healthy ? 200 : 503).json({
    status: redis.healthy ? 'ok' : 'degraded',
    backend,
    redis,
    failOpen: redisStore.options.failOpen,
    uptimeSeconds: Math.floor(process.uptime())
  });
});

app.get('/api/status', (req, res) => {
  res.json({
    message: 'Rate limiter is active',
    backend,
    server: process.env.SERVER_ID ?? 'primary',
    // The normalised form, which is what the bucket is actually keyed by.
    yourIdentity: normalizeIdentifier(req.ip ?? 'unknown'),
    endpoints: {
      '/api/public': '120 req/min, burst 100',
      '/api/expensive': `5 req/min${USE_REDIS ? ', shared across servers' : ''}`,
      '/api/with-key': '10 req/min per recognised API key, else per IP',
      '/api/login': '3 req/min',
      '/api/admin': `10 req/min${ADMIN_TOKEN ? ', bypassable with X-Admin-Token' : ''}`,
      '(all routes)': '300 req/min aggregate'
    },
    adminEndpointsEnabled: Boolean(adminAuth),
    guarantees: USE_REDIS
      ? [
          'One bucket per (scope, identifier), shared by every server',
          'Refill and consume are atomic (single Lua script)',
          'Time comes from Redis, so server clock skew cannot shift limits',
          'A Redis outage cannot hang a request; behaviour is set by failOpen'
        ]
      : ['Buckets live in this process only; use STORE=redis for more than one server'],
    tip: 'Check the RateLimit-* response headers'
  });
});

app.get('/', (req, res) => {
  res.json({
    message: `rate-limiter demo (${backend})`,
    endpoints: [
      'GET /health',
      'GET /api/status',
      'GET /api/public - 120 req/min',
      'GET /api/expensive - 5 req/min',
      'GET /api/with-key - X-Api-Key based',
      'POST /api/login - 3 req/min',
      'GET /api/admin - 10 req/min'
    ],
    testCommand: `curl -i http://localhost:${PORT}/api/expensive`
  });
});

// Express 5 forwards rejected async handlers here; the middleware also routes
// its own failures through next(err) rather than rejecting.
app.use((err, req, res, next) => {
  console.error('[Server] unhandled error:', err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

async function start() {
  if (USE_REDIS) {
    try {
      await redisStore.connect();
      console.log('[Server] Redis connected');
    } catch (err) {
      if (process.env.REQUIRE_REDIS === '1') {
        console.error('[Server] Redis unreachable and REQUIRE_REDIS=1:', err.message);
        await redisStore.close();
        process.exit(1);
      }
      console.warn(
        `[Server] starting without Redis (${err.message}); requests will be ` +
          `${redisStore.options.failOpen ? 'allowed' : 'rejected'} until it recovers`
      );
    }
  }

  const server = app.listen(PORT, () => {
    console.log(`[Server] rate-limiter demo (${backend}) listening on http://localhost:${PORT}`);
    if (!ADMIN_TOKEN) {
      console.log('[Server] ADMIN_TOKEN not set: admin endpoints and the bypass are disabled');
    }
  });

  installShutdownHandlers(server, {
    onShutdown: async () => {
      await redisStore?.close();
      await rateLimiter.closeSharedMemoryStore();
    }
  });

  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('[Server] failed to start:', err);
    process.exit(1);
  });
}

module.exports = { app, start, redisStore };
