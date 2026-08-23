'use strict';

/**
 * Library entry point.
 *
 * Requiring this module must never start a server - `package.json:main` used to
 * point at the demo, so `require('rate-limiter')` opened a listening socket on
 * port 3000. The demos live behind `npm start`.
 *
 * `RedisStore` is deliberately not re-exported here: `require('rate-limiter/
 * redis-store')` reaches it via the subpath export in package.json, which keeps
 * the `redis` package out of the module graph for in-memory-only users.
 */

const createRateLimiter = require('./middleware/rateLimiter');
const MemoryStore = require('./storage/memoryStore');

module.exports = createRateLimiter;
module.exports.createRateLimiter = createRateLimiter;
module.exports.getSharedMemoryStore = createRateLimiter.getSharedMemoryStore;
module.exports.closeSharedMemoryStore = createRateLimiter.closeSharedMemoryStore;
module.exports.MemoryStore = MemoryStore;
