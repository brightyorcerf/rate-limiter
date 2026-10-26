'use strict';
// Per-check latency of RedisStore.checkLimit while Redis is healthy, hung
// (SIGSTOP: socket stays open, nothing answers) and dead (SIGKILL: connection
// refused), then after Redis comes back. 300 sequential checks per phase.
//
//   redis-server --port 6391 --save '' --daemonize yes --pidfile $PWD/experiments/redis.pid
//   caffeinate -dims node experiments/outage.js
//
// It SIGSTOPs, SIGKILLs and restarts that Redis, so never point it at a real one.

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const RedisStore = require('../src/storage/redisStore');

const DIR = process.env.REDIS_DIR ?? __dirname; // where redis.pid lives
const PORT = 6391;
const N = 300;
const pid = () => Number(fs.readFileSync(path.join(DIR, 'redis.pid'), 'utf8'));
const startRedis = () => execSync(`redis-server --port ${PORT} --save '' --appendonly no --daemonize yes --pidfile ${DIR}/redis.pid --logfile ${DIR}/redis.log`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function q(xs, p) { const s = xs.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; }

async function phase(store, label) {
  const lat = []; let degraded = 0;
  for (let i = 0; i < N; i++) {
    const t0 = process.hrtime.bigint();
    const r = await store.checkLimit('client', { scope: 'outage', capacity: 1e9, refillRate: 1e9 });
    lat.push(Number(process.hrtime.bigint() - t0) / 1e6);
    if (r.degraded) degraded++;
  }
  const total = lat.reduce((a, b) => a + b, 0);
  console.log(`${label.padEnd(22)} p50 ${q(lat, .5).toFixed(2).padStart(7)}  p99 ${q(lat, .99).toFixed(2).padStart(7)}  max ${Math.max(...lat).toFixed(2).padStart(7)} ms   degraded ${String(degraded).padStart(3)}/${N}   total ${(total / 1000).toFixed(1)} s`);
}

(async () => {
  const store = new RedisStore({ url: `redis://127.0.0.1:${PORT}`, logger: { info() {}, warn() {}, error() {} } });
  await store.connect();
  for (let i = 0; i < 200; i++) await store.checkLimit('client', { scope: 'outage', capacity: 1e9, refillRate: 1e9 }); // warm-up

  await phase(store, 'healthy');

  process.kill(pid(), 'SIGSTOP');
  await phase(store, 'hung (SIGSTOP)');
  process.kill(pid(), 'SIGCONT');
  await sleep(500);
  await phase(store, 'resumed');

  process.kill(pid(), 'SIGKILL');
  await sleep(300);
  await phase(store, 'dead (SIGKILL)');

  startRedis();
  await sleep(2500); // reconnect backoff is capped at 2 s
  await phase(store, 'restarted');

  console.log('metrics', JSON.stringify(store.metrics));
  await store.close();
})();
