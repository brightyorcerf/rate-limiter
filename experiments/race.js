'use strict';
// Race reproduction: M processes hammer one bucket of capacity K with refill 0,
// so exactly K checks may ever be admitted. Compare a naive read-then-write
// implementation against RedisStore's Lua script.
//
//   redis-server --port 6391 --save '' --daemonize yes
//   M=4 INFLIGHT=1 node experiments/race.js
//
// M = processes, INFLIGHT = concurrent checks per process. Run under
// `caffeinate -dims` on macOS so sleep can't land inside a trial.

const { fork } = require('node:child_process');
const path = require('node:path');
const redis = require('redis');
const RedisStore = require('../src/storage/redisStore');

const URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6391';
const K = 100;            // bucket capacity
const M = Number(process.env.M ?? 4);               // worker processes ("servers")
const TOTAL = 1000;                                 // checks across all workers
const PER_WORKER = TOTAL / M;
const INFLIGHT = Number(process.env.INFLIGHT ?? PER_WORKER); // concurrent checks per worker
const TRIALS = 10;

// Naive: read state, decide in JS, write state back. Two round trips, no atomicity.
async function naiveCheck(client, key) {
  const [tokens] = await client.hmGet(key, ['tokens']);
  const t = tokens === null ? K : Number(tokens);
  if (t < 1) return false;
  await client.hSet(key, { tokens: String(t - 1) });
  return true;
}

// Run PER_WORKER checks with at most INFLIGHT outstanding at once.
async function pool(fn) {
  let next = 0, ok = 0;
  const lane = async () => { while (next++ < PER_WORKER) if (await fn()) ok++; };
  await Promise.all(Array.from({ length: INFLIGHT }, lane));
  return ok;
}

async function worker(mode, key) {
  let admitted = 0;
  if (mode === 'naive') {
    const client = redis.createClient({ url: URL });
    await client.connect();
    admitted = await pool(() => naiveCheck(client, key));
    await client.quit();
  } else {
    const store = new RedisStore({ url: URL, logger: { info() {}, warn() {}, error() {} } });
    await store.connect();
    admitted = await pool(async () => {
      const x = await store.checkLimit(key, { scope: 'race', capacity: K, refillRate: 0 });
      return x.allowed && !x.degraded;
    });
    await store.close();
  }
  return admitted;
}

if (process.argv[2] === 'child') {
  const [, , , mode, key] = process.argv;
  // Wait for the parent's go signal so all workers start together.
  process.on('message', async () => {
    process.send(await worker(mode, key));
    process.exit(0);
  });
  process.send('ready');
} else {
  (async () => {
    const admin = redis.createClient({ url: URL });
    await admin.connect();
    const results = { naive: [], lua: [] };
    for (let trial = 0; trial < TRIALS; trial++) {
      for (const mode of ['naive', 'lua']) {
        const key = `${mode}-${trial}-${Date.now()}`;
        const kids = Array.from({ length: M }, () => fork(__filename, ['child', mode, key]));
        await Promise.all(kids.map((k) => new Promise((res) => k.once('message', res))));
        const counts = kids.map((k) => new Promise((res) => k.once('message', res)));
        kids.forEach((k) => k.send('go'));
        const total = (await Promise.all(counts)).reduce((a, b) => a + b, 0);
        results[mode].push(total);
      }
    }
    await admin.quit();
    const fmt = (xs) => `min ${Math.min(...xs)}  median ${xs.slice().sort((a, b) => a - b)[xs.length >> 1]}  max ${Math.max(...xs)}`;
    console.log(`K=${K}  M=${M} processes  ${PER_WORKER} checks each  inflight=${INFLIGHT}  ${TRIALS} trials`);
    console.log('naive admitted:', results.naive.join(' '), '|', fmt(results.naive));
    console.log('lua   admitted:', results.lua.join(' '), '|', fmt(results.lua));
  })();
}
