# Architecture

This document explains how the rate limiter works and why each decision was made. The README tells you how to use the library. This one tells you how to defend it.

Everything here points at real code. Where the implementation is naive, or where a decision has a cost, that is said out loud, because an interviewer will find those spots and "I know, here is the trade-off" is a much stronger answer than being surprised.

Contents:

1. [The problem, stated properly](#1-the-problem-stated-properly)
2. [Choosing an algorithm](#2-choosing-an-algorithm)
3. [The data model](#3-the-data-model)
4. [Atomicity, or why the obvious code is wrong](#4-atomicity-or-why-the-obvious-code-is-wrong)
5. [The storage seam](#5-the-storage-seam)
6. [Failure modes](#6-failure-modes)
7. [Identity is the whole ballgame](#7-identity-is-the-whole-ballgame)
8. [Scaling, one order of magnitude at a time](#8-scaling-one-order-of-magnitude-at-a-time)
9. [Where this touches DDIA](#9-where-this-touches-ddia)
10. [Interview drill](#10-interview-drill)
11. [What I would build next](#11-what-i-would-build-next)

A map of the code, so the file names below mean something:

```
src/
  index.js                    public surface; RedisStore is a lazy getter
  middleware/rateLimiter.js   Express glue: identity, headers, 429, metrics
  algorithms/tokenBucket.js   the arithmetic, in-process, no I/O
  storage/memoryStore.js      Map of buckets, LRU bound, idle sweep
  storage/redisStore.js       one Lua script, plus everything a network adds
  internal/identity.js        normalising the one attacker-controlled input
  internal/validate.js        eager argument checks, withTimeout
  demo/                       two runnable servers, not part of the library
```

---

## 1. The problem, stated properly

Start with the thing that goes wrong.

You have an endpoint. It does something expensive: a password check with bcrypt, a report query, a call out to a payment provider. It costs you 50ms of CPU or a fraction of a cent. One user calling it a hundred times a second is not a user, it is a bill, or an outage, or a credential-stuffing run.

The naive framing is "stop bad actors". That framing produces bad systems, because you cannot tell a bad actor from an enthusiastic one at request time. The useful framing is admission control: your service has a finite capacity, and you want to decide, cheaply and locally, which requests get to consume it.

That reframing has three consequences that shape everything in this repo.

First, the decision has to be cheap. If deciding whether to admit a request costs as much as serving it, you have not shed load, you have doubled it. This is why the whole check is one round trip to Redis and about 0.4ms of added p50 latency, and why the arithmetic is a subtraction rather than a query over a request log.

Second, the decision has to be shared. If you run three servers behind a load balancer and each enforces "60 per minute" locally, your actual limit is 180 per minute, and it drifts every time you autoscale. The limit is a property of the fleet, not of a process, which is the entire reason Redis is in the picture.

Third, the decision is on the critical path of every single request, including the ones you care about. So the limiter's failure mode is your service's failure mode. A limiter that hangs when Redis is slow has converted a cache outage into a total outage. Section 6 is about that, and it is the part of this codebase with the most defensive code in it.

Rate limiting is also not one feature. It is at least four, and they want different configurations:

| Goal | Typical identity | Typical shape |
|---|---|---|
| Protect a scarce resource | IP or user | low sustained rate, small burst |
| Enforce a paid quota | API key or tenant | high rate, billing-grade accuracy |
| Slow down credential stuffing | IP plus username | very low rate, long window |
| Keep one tenant from starving others | tenant id | fairness, not a hard cap |

This library is built for the first and third well, the second approximately, and the fourth not at all. Section 11 says what would need to change.

---

## 2. Choosing an algorithm

The interesting question is not "which algorithm is best". It is "what does each one actually count, and what does it get wrong at the edges".

Set up a concrete case to compare them: a limit of 60 requests per minute, and a client that sends 60 requests in the last second of one minute and 60 more in the first second of the next.

### Fixed window

Keep a counter per (client, minute). Increment, reject above 60, let the key expire.

```
minute 1                          minute 2
|.........................[60]|[60].........................|
                          ^^^^^^^^^
                          120 requests in ~2 seconds, both windows "legal"
```

It is one `INCR` and it is trivially correct in the sense that it never allows more than 60 per named window. It is also wrong for the thing you actually care about, which is instantaneous load: the boundary lets through 2x the limit in a short span. It also produces a stampede, because every client's window resets at the same wall-clock instant.

### Sliding window log

Store the timestamp of every request in a sorted set. On each request, drop entries older than 60 seconds, count what remains, and reject above 60.

This is exactly right. It is also the only option here whose memory cost scales with your rate limit rather than with your client count: 60 timestamps per client, not 2 numbers. At a limit of 10,000 per minute that is 10,000 members per client per window, and the trim is O(log N) per removal. Precision you pay for in bytes.

### Sliding window counter

Keep the current and previous fixed-window counts, and interpolate:

```
estimate = current + previous * (fraction of the previous window still in view)
```

Cheap, no boundary cliff, and a well known approximation error when traffic is bursty inside a window (it assumes the previous window's requests were spread evenly). Cloudflare published numbers showing the error is small in practice. This is the pragmatic default for a lot of production systems and would have been a defensible choice here.

### Leaky bucket

Requests enter a queue that drains at a fixed rate. Perfectly smooth output, no bursts at all.

The word "queue" is the problem. Queueing means holding requests, which means holding connections and memory, which means a slow client can pin resources. For an HTTP middleware whose job is to shed load, holding load is precisely the wrong instinct. Leaky bucket is the right model for an outbound worker draining a job queue, not for an inbound admission gate.

### Token bucket, which is what this uses

A bucket holds up to `capacity` tokens, refilling at `refillRate` per second. A request spends `cost` tokens, or is rejected.

Two numbers describe it, and they are independently useful:

- `refillRate` is the sustained rate you are willing to serve.
- `capacity` is how much slack you will tolerate at once.

That separation is the reason it wins here. Look at the `api` preset in `src/middleware/rateLimiter.js:238`: 1000 per minute sustained, capacity 200. That says "over an hour you may make 60,000 calls, but I will never let you fire more than 200 back to back". No counter-based scheme expresses that in two numbers. In fixed or sliding window schemes, burst tolerance and sustained rate are the same knob.

The state is also tiny and, crucially, lazily evaluated. There is no timer refilling anything. A bucket is a token count plus the timestamp it was last touched, and the current state is a pure function of those two plus "now":

```js
// src/algorithms/tokenBucket.js:62
refill() {
  const now = this.now();
  const elapsedMs = now - this.lastRefill;

  if (elapsedMs <= 0) {          // clock went backwards; mint nothing, re-anchor
    this.lastRefill = now;
    return;
  }
  this.tokens = Math.min(this.capacity, this.tokens + (elapsedMs / 1000) * this.refillRate);
  this.lastRefill = now;
}
```

Everything else in the class calls `refill()` first and then does arithmetic. `consume` at `:78`, `getRetryAfter` at `:94`, `getResetMs` at `:106`, `getState` at `:117`. If you understand those eight lines you understand the algorithm; the other 120 lines of that file are edge cases and documentation.

### Comparison

| | State per client | Boundary burst | Burst tolerance separately tunable | Cost per request |
|---|---|---|---|---|
| Fixed window | 1 counter | up to 2x | no | 1 INCR |
| Sliding log | N timestamps | none | no | O(log N) trim, N memory |
| Sliding counter | 2 counters | small, approximate | no | 2 reads |
| Leaky bucket | queue | none | no, and it queues | queue memory |
| Token bucket | 2 numbers | bounded by `capacity` | yes | 1 script call |

### Where token bucket is the wrong answer

Three cases, and being able to name them is the point.

If you need an exact quota for billing ("10,000 API calls per month, and the invoice must match"), a token bucket is the wrong tool. It is a rate control, not a ledger. Any degraded path, any eviction, any failover leaks quota. Bill from an append-only usage log, and use the limiter only to keep the log from being flooded.

If you must never allow a burst, for instance because a downstream partner API rejects anything above 10 requests per second regardless of your average, then you want capacity equal to one and effectively a leaky bucket.

And if the question is "how many requests did this client make in the last hour", a token bucket cannot tell you. It does not remember requests. It remembers a number.

### The edge cases that are represented explicitly

Two configurations have no finite answer to "when can I retry", and the code refuses to invent one:

- `refillRate === 0`, meaning `requestsPerMinute: 0`, which is a deny-all switch. Nothing ever refills.
- `cost > capacity`, a request that the bucket could never satisfy even when full.

Both return `Infinity` from `getRetryAfter` (`src/algorithms/tokenBucket.js:99`), and the middleware is careful never to turn that into a header:

```js
// src/middleware/rateLimiter.js:85
const unsatisfiable = !result.allowed && !Number.isFinite(result.retryAfterMs);
if (!unsatisfiable && Number.isFinite(result.resetMs)) { ...set reset headers... }
```

Two failures are being avoided at once. The mechanical one is that `new Date(Infinity).toISOString()` throws, so a naive implementation 500s instead of 429s. The semantic one is worse: sending `Retry-After: 0` to a client that will never be allowed produces a client that retries in a hot loop forever. `Retry-After` is also floored at 1 second at `:93` for the same reason. The JSON body uses `null` for this case (`:201`), which is honest: waiting will not help.

The second one is caught even earlier. `cost > capacity` throws at construction time (`src/middleware/rateLimiter.js:122`) rather than rejecting every request in production at 3am.

### Reconfiguring a live bucket

A bucket in memory outlives a config change, so what happens when you deploy `requestsPerMinute: 100` over a running `requestsPerMinute: 10`?

`reconfigure` (`src/algorithms/tokenBucket.js:43`) preserves the consumed fraction rather than the absolute count:

```js
const fractionRemaining = this.capacity === 0 ? 1 : this.tokens / this.capacity;
this.capacity = capacity;
this.refillRate = refillRate;
this.tokens = Math.min(capacity, capacity * fractionRemaining);
```

Preserving the absolute count breaks in both directions. Growing 10 to 100 with 2 tokens left leaves the client at 2 out of 100, which silently strips quota they were entitled to. Shrinking 100 to 10 with 80 tokens left leaves them at 10 out of 10 (clamped), handing out a free full bucket to exactly the clients who had been hammering you least. Fraction is the only interpretation that is stable under both.

---

## 3. The data model

There is no SQL database here, so "schema" means the key space, the value encoding, and the expiry policy. That is the real data model, and it is where most of the design decisions actually live.

### The key

```js
// src/storage/redisStore.js:217
getKey(scope, identifier) {
  return `${this.options.keyPrefix}${scope}|${identifier}`;
}
```

Producing, for example:

```
ratelimit:preset-api|203.0.113.7
ratelimit:expensive|key:live_a1b2c3
ratelimit:auto-9f2c1b7d04|h:5f4dcc3b5aa765d6
└────────┘└──────────┘ └──────────────────┘
 prefix     scope        normalised identifier
```

Three parts, each earning its place.

The prefix (`ratelimit:`, configurable) is namespace hygiene. Redis is frequently shared with a cache and a session store; the prefix is what makes `SCAN ratelimit:*` and a targeted `resetAll` possible without touching anyone else's keys.

The scope is the important one. A client is not one bucket, it is one bucket per limiter. Without a scope, two limiters sharing a store share a bucket, and then a 5-per-minute endpoint and a 120-per-minute endpoint fight over the same token count: exhausting the strict one locks you out of the relaxed one, and whichever request arrives last decides what `capacity` even is. That last part is not hypothetical, it is what `reconfigure` would do on every alternating request.

When you do not name a scope, the default is a hash of the limiter's own configuration:

```js
// src/internal/identity.js:75
function scopeFor({ capacity, refillRate, cost }) {
  const canonical = `c=${capacity};r=${refillRate};t=${cost}`;
  return `auto-${crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 10)}`;
}
```

This is a content-addressed namespace, and the property that matters is that it is a pure function of the config. Ten servers configured identically compute the same scope with zero coordination, so distributed limiting works out of the box, while a differently configured limiter can never collide with it.

It has a sharp edge worth naming before someone else does. Changing `requestsPerMinute` changes the scope, which means during a rolling deploy the old pods and new pods are writing to different keys, and every client effectively holds two buckets until the old ones expire. For a tightening change that is a temporary hole. This is the argument for setting `scope` explicitly in production, which is also why every preset does (`src/middleware/rateLimiter.js:227`).

The separator is `|`, and it is unambiguous because `normalizeScope` (`src/internal/identity.js:86`) enforces `^[A-Za-z0-9._:-]{1,64}$`, which excludes `|`. So the first `|` always ends the scope, even when the identifier contains one. That is what lets `getStats` split a key back apart at `src/storage/redisStore.js:665` and lets `reset` match `ratelimit:*|<id>` across every scope at `:552`.

There are no cluster hash tags in the key. That is deliberate and it is worth knowing why the absence is correct: `checkLimit` touches exactly one key, so it can never raise `CROSSSLOT`, and letting the buckets spread across all slots by their natural hash is exactly the load distribution you want. Hash tags would only help if you needed multi-key atomicity across buckets, and you do not, because a bucket is the unit of consistency here. The cost is paid elsewhere, by the administrative operations in section 6.

### The value

A Redis hash with two fields:

| Field | Type | Meaning |
|---|---|---|
| `tokens` | float, as a string | tokens remaining after the last successful spend |
| `last_refill` | integer ms, as a string | Redis server time when that spend happened |

That is the entire persisted state. Everything a caller sees, remaining tokens, retry-after, reset time, is derived from those two numbers plus the current time and the configuration passed in on the request.

Notice what is not stored: capacity and refill rate. They arrive as `ARGV` on every call. This is what makes a config change take effect immediately with no migration, and it is why the Lua script and the in-memory bucket can share one contract. It also means the store never disagrees with the application about what the limit is, because it has no opinion of its own. The cost is four extra arguments on the wire per request, which is nothing.

Tokens are stored as a float on purpose. Rounding to integers at rest would either leak quota or destroy it on every single request, and the error compounds at high request rates. Rounding happens exactly once, at the boundary, with `math.floor` for the reported `remaining` (`src/storage/redisStore.js:119`) and `Math.floor` in the memory store (`src/storage/memoryStore.js:121`). Flooring rather than rounding means the header never promises a token that is not fully there.

Rough size: the key string is about 30 to 50 bytes, and a two-field hash in listpack encoding plus the key object and dictionary entry lands somewhere around 150 to 250 bytes per tracked client. Call it 200. A million active clients is therefore on the order of 200MB, which is a number you can reason about on a 4GB Redis instance. Confirm it for your own key shapes with `MEMORY USAGE ratelimit:...` rather than trusting my arithmetic.

### Expiry

Nothing deletes buckets explicitly on the Redis path. Every write sets a TTL, and the TTL is derived rather than fixed:

```js
// src/storage/redisStore.js:226
ttlFor(capacity, refillRate) {
  if (refillRate <= 0) return maxTtlSeconds;
  const secondsToFull = Math.ceil(capacity / refillRate);
  return Math.min(maxTtlSeconds, Math.max(minTtlSeconds, secondsToFull + ttlPaddingSeconds));
}
```

The reasoning is a two-sided constraint, which is the fun kind.

Too short and the TTL becomes a bypass. If a bucket expires while a client is still being throttled, the next request finds no key, creates a fresh full bucket, and the client just got their limit reset by waiting less time than the limit implies. So the floor is "however long this bucket needs to refill completely", `capacity / refillRate`, because after that point the bucket is full and an expired key and a live key are indistinguishable.

Too long and you are paying memory rent for clients who left. A one-time visitor should not occupy Redis for a day.

Padding (60s), a floor (60s) and a ceiling (24h) keep it from getting silly at the extremes. The ceiling is also what covers the deny-all case, where `refillRate` is 0 and "time to refill" is infinite.

Then there is the detail in the Lua script that ties it together:

```lua
-- src/storage/redisStore.js:95
if redis.call('EXISTS', key) == 1 then
  redis.call('EXPIRE', key, ttl)
end
```

A rejected request writes no state, because the token count is a pure function of `last_refill` and rewriting identical values only amplifies writes during exactly the flood you are trying to survive. But the TTL still has to be refreshed, or a sustained attacker expires their own bucket mid-attack and is handed a full one. Refuse to write the data, refresh the lease. Getting only half of that right is a real bug, and the wrong half is a security hole.

### The same model in memory

`MemoryStore` is a `Map` keyed by `scope|identifier` holding live `TokenBucket` objects (`src/storage/memoryStore.js:43`). No TTL exists in a `Map`, so reclamation is two mechanisms instead of one:

A sweep every 10 minutes drops buckets idle longer than an hour (`:209`). It walks the entire map, which is O(n) and fine at the default bound of 100,000 entries. The timer is `unref`'d at `:202`, which sounds like a footnote and is not: without it, importing this library keeps a Node process alive forever, and the failure looks like "our CLI hangs on exit" rather than anything to do with rate limiting.

Between sweeps, an LRU bound (`:91`). The `Map` preserves insertion order, and `getBucket` deletes and reinserts on every hit (`:70`), so iteration order is least-recently-used order and eviction is `buckets.keys().next()`. An LRU in six lines with no extra data structure.

The bound exists because the key space is attacker-controlled. Every distinct identifier allocates. An attacker with a /64 of IPv6 has 18 quintillion identifiers and can grow your map until the process dies, so the bound converts an unbounded memory attack into a bounded fidelity loss.

Be honest about what that loss is: evicting a bucket grants its owner a fresh full allowance. An attacker who can cycle 100,000 identifiers faster than the sweep can flush every legitimate client's bucket out of the map, which resets everyone's quota, including their own. In-memory mode is therefore only safe when the identifier space is bounded and trusted (a validated API key set) or when you accept that memory mode is single-node best-effort anyway. Redis does not have this problem, because expiry is per-key and time-based rather than global and pressure-based.

---

## 4. Atomicity, or why the obvious code is wrong

Here is the version everybody writes first:

```js
const tokens = await redis.get(key);
if (tokens > 0) await redis.set(key, tokens - 1);
```

Two round trips, and no relationship between them. Trace two servers through it with one token left:

```
        server A                    redis                  server B
           |                          |                        |
 t0        |------ GET key ---------->| tokens = 1             |
 t1        |<----- 1 -----------------|                        |
 t2        |                          |<------ GET key --------|
 t3        |                          |------- 1 ------------->|
 t4        |------ SET key 0 -------->|                        |
 t5        |                          |<------ SET key 0 ------|
           |                          |                        |
        allowed                   tokens = 0               allowed
```

Both requests are admitted. One token bought two requests. This is a lost update, and the window is exactly the network round-trip time, which means it is not rare under load, it is the common case. At 1,000 requests per second across a fleet, with a 0.5ms round trip, you have hundreds of overlapping read-modify-write pairs every second. Your "60 per minute" quietly becomes "somewhere between 60 and however many servers you have times 60".

The fix has to make read, refill, decide, and write a single indivisible step. Redis gives you four ways to do that and they are not equally good:

`WATCH`/`MULTI`/`EXEC` gives optimistic concurrency: watch the key, and the transaction aborts if anyone touched it. Correct, but it converts contention into retries, and the hot keys under a rate limiter are precisely the contended ones. The busiest attacker gets the most retries.

`INCR` is atomic and would work for a fixed window counter, but a token bucket needs conditional arithmetic against elapsed time, and `INCR` cannot branch.

A Redis module or the `CL.THROTTLE` command from redis-cell would be the production answer if you control the server. You often do not (managed Redis, ElastiCache, most PaaS Redis add-ons ship no modules), and depending on one turns "add rate limiting" into an infrastructure project.

Lua via `EVAL`/`EVALSHA` runs on the server, and Redis executes it atomically because Redis is single-threaded for command execution: while your script runs, nothing else runs. That is available everywhere, needs no server changes, and turns the whole cycle into one round trip. That is what this uses (`src/storage/redisStore.js:54`).

The script is 60 lines and worth reading in full in the source, but the shape is:

```lua
local t   = redis.call('TIME')                              -- 1. one clock
local now = (tonumber(t[1]) * 1000) + math.floor(tonumber(t[2]) / 1000)

local state = redis.call('HMGET', key, 'tokens', 'last_refill')   -- 2. read
if tokens == nil then tokens = capacity; last_refill = now end     --    or init

local elapsed = now - last_refill                            -- 3. refill
if elapsed < 0 then elapsed = 0 end
tokens = math.min(capacity, tokens + (elapsed / 1000) * rate)

if requested <= capacity and tokens >= requested then        -- 4. decide
  tokens = tokens - requested
  allowed = 1
end

if allowed == 1 then                                         -- 5. write
  redis.call('HSET', key, 'tokens', tokens, 'last_refill', now)
  redis.call('EXPIRE', key, ttl)
elseif redis.call('EXISTS', key) == 1 then
  redis.call('EXPIRE', key, ttl)                             --    lease only
end
```

Three things in there are load-bearing beyond the atomicity.

### The clock belongs to Redis

`redis.call('TIME')`, not a timestamp passed in from Node.

This is the single most important line for correctness in a distributed deployment, and it is the one most implementations get wrong. Suppose server A's clock is 3 seconds fast. A writes `last_refill = now + 3s`. Server B then reads that key, computes `elapsed = now - last_refill = -3s`, and multiplies a negative elapsed time by the refill rate. Without the clamp, B removes tokens for time that has not happened. With the clamp, B just refills nothing, and the bucket is frozen for 3 seconds. Either way, the client's limit now depends on which server they happen to hit.

Reading time inside the script means every server sharing a bucket shares a clock by construction, and no amount of NTP drift on your application fleet can affect it. This is a nice illustration of a general distributed systems move: rather than trying to synchronise clocks, remove the need for them to agree by making one node authoritative for the value.

The line above it is the price:

```lua
if redis.replicate_commands then redis.replicate_commands() end
```

`TIME` is non-deterministic, and old Redis replicated Lua scripts by shipping the script to replicas to re-run. A script that reads the clock would produce different results on the replica and diverge. `replicate_commands()` switches to effect replication, where the resulting `HSET` and `EXPIRE` are replicated instead of the script. Redis 5 and later do this by default, and the guard keeps it working on older servers without erroring on newer ones.

### Rejections do not write

Covered in section 3, but it is a good thing to volunteer in an interview because it shows you thought about the attack case rather than the happy path. Under a flood, the overwhelming majority of requests are rejections. Making the rejection path read-mostly means the flood costs one write per accepted request plus a cheap `EXPIRE`, instead of a write per attempt. It also keeps AOF and replication traffic proportional to legitimate traffic rather than to attack traffic.

### EVALSHA, with a reload path

Shipping 60 lines of Lua on every request wastes bandwidth and re-parses the script server-side. So it is registered once with `SCRIPT LOAD` at connect (`src/storage/redisStore.js:375`) and invoked by its SHA1.

The catch is that Redis's script cache is not durable. A restart, a `SCRIPT FLUSH`, or a failover to a replica that never saw the script all produce `NOSCRIPT` on the next `EVALSHA`. So `runScript` (`:434`) catches exactly that error, reloads, and retries once. Not a retry loop: one reload, then let it fail, because if the reload did not fix it something else is wrong and hiding that behind retries makes the outage harder to diagnose.

On a cluster it gets worse in an interesting way. `SCRIPT LOAD` does not propagate between masters, and `EVALSHA` is routed by key slot. Load the script on one node and roughly two-thirds of your keys will `NOSCRIPT` on first use. So `loadScript` fans out to every master (`:377`), and the `NOSCRIPT` recovery re-fans-out rather than reloading a single node, because the node that is missing the script is not necessarily the node the client would pick.

### What the atomicity does not buy you

Worth saying plainly, because it is the most sophisticated objection someone can raise.

The script is atomic on one master. Redis replication is asynchronous. If that master dies after acknowledging writes that the replica never received, and the replica is promoted, those spends are simply gone: clients get their tokens back. There is no `WAIT`, no quorum, no fencing token in this design.

This is the same class of problem Kleppmann raised about Redlock, and the right answer here is not "add consensus", it is "this is a rate limiter". Losing some quota during a failover means a brief window of over-admission, which is a performance event, not a correctness violation. If you were building a distributed lock you would need consensus and fencing tokens. Since you are building admission control, buying linearizable durability would cost you an order of magnitude of latency on every request to protect against a rare event whose worst outcome is "the limit was briefly loose". That trade is a bad one, and being able to explain why you did not do the more rigorous thing is more convincing than having done it.

---

## 5. The storage seam

Both stores implement one contract, and it is small enough to state completely:

```
checkLimit(identifier, { scope, capacity, refillRate, tokens }) -> Promise<{
  allowed:      boolean
  limit:        number        // capacity in force
  remaining:    number        // whole tokens left, floored
  retryAfterMs: number        // 0 when allowed, Infinity when never
  resetMs:      number        // until back at capacity, Infinity when never
  degraded:     boolean       // the store could not do its job
}>
```

Plus `reset`, `resetAll`, `getStats`, `close`. The middleware duck-types it at wire-up time (`src/internal/validate.js:56`), checking for `checkLimit` and `reset`, so a typo'd store object fails when you build the app rather than on the first production request.

`checkLimit` is `async` even in the memory store, where nothing awaits anything. That is not accidental. If the contract were sync-or-async depending on backend, the middleware would need two code paths, and swapping the store would change the timing of everything downstream. One extra microtask per request buys a store you can substitute without reading the calling code.

Some deliberate asymmetries between the two:

| | MemoryStore | RedisStore |
|---|---|---|
| Where the arithmetic lives | `TokenBucket` in JS | Lua on the server |
| Clock | `Date.now()`, injectable | Redis `TIME` |
| Reclamation | LRU bound plus idle sweep | per-key derived TTL |
| Failure | cannot fail | fail-open or fail-closed, always bounded |
| Correct across N servers | no | yes |

Notice the arithmetic is written twice, once in JavaScript and once in Lua. That is real duplication and a real risk: the two could drift. It is mitigated rather than eliminated, by tests that assert both backends produce identical values for identical state (`tests/memoryStore.test.js`, `tests/redisStore.test.js`), which is why the README can claim they agree. The alternative, running the JS arithmetic against values fetched from Redis, would reintroduce exactly the race in section 4. Given the choice between duplicated logic and a lost update, duplicate the logic and test the equivalence.

The seam pays for itself in three places beyond testability. `npm test` runs the full middleware suite with zero infrastructure. `require('rate-limiter')` does not pull in `redis` at all unless you ask for it, because `RedisStore` is a lazy property getter (`src/index.js:27`). And a single-instance deployment does not need to run Redis to get correct limiting, which is a real cost saving for small services and a real fidelity trap for large ones.

That trap is worth being loud about. The memory store is not "Redis but slower", it is a different guarantee. Three pods with a memory store each enforce the limit independently, so your real limit is 3x what you configured, and it changes when you autoscale. The store you pick is a correctness decision, not a performance one.

### The request lifecycle

Putting it together, one request through the whole thing:

```
  HTTP request
       |
       v
  [ skip(req)? ] ------ yes -----> next()                    rateLimiter.js:155
       | no
       v
  [ identifier(req) ] -- null ---> next() + warn once        rateLimiter.js:160
       |                           (metrics.unidentified)
       v
  normalizeIdentifier()                                      identity.js:37
       |  bound length, strip control chars, fold ::ffff:
       v
  store.checkLimit(id, { scope, capacity, refillRate, tokens })
       |
       +--- MemoryStore ---> Map lookup -> reconfigure -> consume    memoryStore.js:105
       |
       +--- RedisStore  ---> ensureReady -> EVALSHA -> withTimeout   redisStore.js:457
                                  |
                                  +--- throws? ---> degrade()        redisStore.js:508
       |
       v
  applyHeaders(res, result)                                  rateLimiter.js:68
       |  RateLimit-*, X-RateLimit-*, Retry-After
       v
  [ allowed? ] --- yes ---> next()
       | no
       v
  handler(req, res, next)  or  429 JSON                      rateLimiter.js:190
```

Everything from `skip` onward is inside one `try` (`rateLimiter.js:154`), and the `catch` calls `next(err)`. That is the difference between a throwing user callback becoming a clean 500 and it becoming an unhandled promise rejection that hangs the request until the client times out. Three user-supplied functions run in there (`skip`, `identifier`, `handler`), plus the store, plus header serialisation. Any of them can throw. None of them can take the process down.

---

## 6. Failure modes

A limiter sits in front of every request, so anything it does badly, it does to everything. This section is the one to bring up unprompted.

### Redis is down

The naive client behaviour makes this catastrophic rather than merely bad. Node-redis by default queues commands while the socket is down and replays them on reconnect. That is a sensible default for a cache and a disaster for a middleware: every request awaits a promise that will not settle until Redis comes back, so connections pile up, the event loop fills with pending work, and your service is hard down because your rate limiter is down. You have made an optional dependency into a required one.

Four mechanisms, all in `RedisStore`, prevent that:

`disableOfflineQueue: true` (`:332` for single node, `:359` for cluster). Commands fail immediately instead of queueing. This is the most important line in the file after the Lua script.

`withTimeout` (`src/internal/validate.js:75`) races every script call against `commandTimeoutMs`, default 250ms. A Redis that is up but slow, which is what actually happens during an incident, is bounded the same as one that is down. Note the honest limitation: this races the promise, it does not cancel the command. Redis may still execute it after you gave up. Consequence: a timed-out request may have spent a token that nobody got the benefit of. Fail-open then admits it anyway, which is fine. Fail-closed rejects a request whose token was already spent, which is a small unfairness, and it is the correct thing to accept rather than paper over.

A connect cooldown (`:244`). Without it, a dead Redis costs one connection attempt per request, which is a SYN flood against a machine that is already having a bad day. With it, one attempt per `reconnectCooldownMs`, and everything else fails fast on the cooldown check.

Fail-fast readiness (`:417`):

```js
async ensureReady() {
  if (this.isReady && this.client) return this.client;
  if (this.client) throw this.offlineError('connection not ready');   // do not wait
  await this.connect();
  ...
}
```

If a client exists but is not ready, node-redis is already reconnecting in the background. Awaiting that is exactly the hanging behaviour being designed out, so this throws instead. The reconnect still happens; requests just do not ride on it.

### Fail open or fail closed

Once the store cannot answer, someone has to decide. `degrade()` (`:508`) does, and the decision is a constructor option with no universal right answer:

| | `failOpen: true` (default) | `failOpen: false` |
|---|---|---|
| During an outage | all requests admitted | all requests rejected with `Retry-After: 1` |
| You are protecting | availability | the upstream |
| The risk you accept | unlimited traffic to your origin | your own users see 429s |
| Good fit | public read API, a limiter used for hygiene | login endpoint, expensive third-party call, anything where "no limit" means "unbounded cost" |

Both paths increment distinct counters, `degradedAllowed` and `degradedDenied` (`:517`, `:528`), and every response carries `degraded: true`. That flag is the point. A rate limiter that silently stops limiting is worse than one that is obviously broken, because you find out from your bill. Alert on `degradedAllowed > 0`.

Logging during an outage has its own failure mode, which is why `logThrottled` (`:760`) exists: the first version emitted one line per request, so a Redis blip became a log flood that made the incident harder to see and cost real money in log ingest. One line per five seconds per distinct error key.

### One shard down, on a cluster

Cluster changes the blast radius, and the code treats it differently on purpose (`:277`):

```js
client.on('error', (err) => {
  if (!this.isCluster) this.isReady = false;   // single node: the connection IS the store
  ...                                          // cluster: one bad node is not the cluster
});
```

A single-node error means the store is unusable, so flip readiness and fail fast. A cluster client re-emits every underlying node's errors on itself, so flipping readiness there would let one dead node degrade every slot, including the two-thirds that are perfectly healthy. Instead, cluster errors are counted and logged, and whichever request actually routes to the dead master fails on its own and gets caught by `checkLimit`'s try/catch.

The cost of that choice, stated plainly: during a total cluster outage, every request pays the full `commandTimeoutMs` (250ms) before degrading, whereas a single-node outage fails in microseconds on the readiness check. Partial-failure isolation is bought with worse total-failure latency. That is the right trade, since total cluster loss is much rarer than one node flapping, but it is a trade and you should know the number.

### Clock problems

Backwards time is handled in both implementations (`tokenBucket.js:66`, and the `elapsed < 0` clamp in the Lua). NTP steps and VM snapshot restores happen, and the invariant is that they must never mint or destroy tokens.

Forwards jumps are not handled, and cannot be with a wall clock. If the clock jumps an hour forward, every bucket refills to capacity. Using a monotonic clock would fix that for a single process but is useless for the shared Redis case, because monotonic clocks are per-machine and meaningless across a fleet. The honest position: the Redis path is exposed to steps on exactly one machine instead of on all of them, which is a large reduction in exposure and not an elimination. DDIA chapter 8 is the long version of this argument.

### Hot keys

All requests for one identifier hit one key, therefore one shard. A single client sending 200,000 requests per second concentrates all of that on one master while your other shards idle. Cluster does not help, because the hot key is the unit of partitioning.

This is inherent to any exact rate limiter: exactness requires a single point of serialisation per counted thing. Mitigations exist and none are free. You can shard the bucket into N sub-buckets with capacity/N each and pick one at random, which restores parallelism and loses precision at the edges. You can put a small local pre-filter in front, which is really the approximate approach in section 8. Or you can drop obvious floods at the CDN or WAF before they reach a process you pay for, which is what large deployments actually do.

### Administrative operations

`getStats` and `resetAll` `SCAN` the keyspace (`:613`). `SCAN` rather than `KEYS`, because `KEYS` is O(N) and blocks the single-threaded server for the entire scan, which on a large instance is a self-inflicted outage. `SCAN` is cursor-based and yields between batches, `COUNT: 500` at `:632`.

It is still O(keyspace) work and it still holds up to 100,000 keys in the Node process (`:613`). These are admin endpoints behind a bearer token for a reason, and `getStats` on a multi-million-key production Redis is a thing to do deliberately, not on a dashboard refresh loop.

On a cluster, `SCAN` cursors are per-node, so there is no such thing as a cluster-wide scan, and `scanKeys` iterates masters and concatenates (`:614`). Multi-key `DEL` across slots fails outright with `CROSSSLOT`, so `deleteKeys` (`:577`) issues one `DEL` per key with a concurrency of 50 on cluster, and batches of 500 on a single node. The single-node batching exists for the same reason `SCAN` replaced `KEYS`: one `DEL` with a million arguments blocks the server just as thoroughly.

### The full table

| Failure | Detection | Response | Cost |
|---|---|---|---|
| Redis down | connect fails, offline queue disabled | `degrade()` per `failOpen` | no limiting, or no traffic |
| Redis slow | `withTimeout` at 250ms | same | command may still run server-side |
| Redis restarts | `NOSCRIPT` on EVALSHA | reload script, retry once | one extra round trip |
| Failover to replica | invisible | recent spends lost | brief over-admission |
| One cluster master down | per-request error | only that slot degrades | 250ms per affected request |
| Clock steps backwards | `elapsed < 0` | clamp to zero, re-anchor | bucket frozen briefly |
| Clock steps forwards | not detected | buckets refill early | free quota |
| Identifier flood, memory | LRU bound | evict oldest | evicted clients get fresh quota |
| Identifier flood, Redis | derived TTL | keys expire on their own | memory until TTL |
| User callback throws | try/catch in middleware | `next(err)`, so a 500 | request fails cleanly |
| Process exits | `unref`'d timers | no hang | none |

---

## 7. Identity is the whole ballgame

Everything above assumes you know who the client is. That assumption is doing enormous work, because the identifier is the one input to this system that the attacker chooses.

It also lands in three dangerous places at once: a Redis key, a `Map` key, and a log line. `src/internal/identity.js` exists so that every path into those three goes through one function.

```js
// src/internal/identity.js:37
function normalizeIdentifier(raw) {
  let id = typeof raw === 'string' ? raw : String(raw);

  const mapped = IPV4_MAPPED.exec(id);
  if (mapped) id = mapped[1];              // ::ffff:1.2.3.4 -> 1.2.3.4

  id = id.replace(CONTROL_CHARS, '').trim();

  if (id.length > MAX_IDENTIFIER_LENGTH) {
    return `h:${hashIdentifier(id)}`;      // hash, never truncate
  }
  return id;
}
```

Four transformations, four distinct attacks or bugs:

IPv4-mapped folding. A dual-stack Node server reports the same client as `1.2.3.4` or `::ffff:1.2.3.4` depending on how the socket was created. Two spellings means two buckets means double the limit, for free, by accident.

Control character stripping. Newlines in an identifier that reaches a log line is log injection: an attacker forges log entries, which is how you end up with an incident report built on fabricated evidence. It also corrupts Redis keys in ways that make administrative tooling misbehave.

A length bound of 128. Without it, a client sends a 10MB header and you store a 10MB Redis key. Repeat with variations and you have filled Redis with keys whose names are the payload.

Hashing rather than truncating past the bound. This one is subtle and it is the detail worth volunteering. If you truncate at 128 characters, then every identifier sharing a 128-character prefix collides into one bucket. An attacker who wants to lock a specific victim out just sends requests with an identifier that shares the victim's prefix and burns their quota. Truncation is a collision oracle. Hashing gives a bounded string with collision resistance instead.

### The proxy problem

`req.ip` is the socket peer address. Behind a load balancer, that is the load balancer.

```
100 clients ---> ALB ---> your app
                          req.ip === the ALB's address
                          one bucket for all 100 clients
                          the first busy one locks out the other 99
```

The fix is `app.set('trust proxy', 1)`, telling Express to read `X-Forwarded-For` instead. Now the inverse hazard appears: if that header is client-supplied and your proxy appends to it rather than overwriting it, an attacker sends `X-Forwarded-For: <random>` on every request and mints a fresh bucket each time. The limit is now decorative.

Both failure modes are one config flag apart, in opposite directions, and neither is safe as a default. So the code does not pick, it warns once (`src/middleware/rateLimiter.js:53`) when it sees `X-Forwarded-For` present while `trust proxy` is unset, describing both hazards. Once, not per request, via a flag on a closure-held `state` object, because a per-request warning is a log flood.

The correct answer depends on infrastructure the library cannot see: how many proxies you control, and whether they overwrite the header. That makes it a deliberate operator decision, and the best a library can do is refuse to guess and make the choice visible.

### Custom identifiers

The interesting configuration is API keys, and the README example (`README.md`, "Custom identifiers") has the important line in it:

```js
identifier: (req) => {
  const key = req.headers['x-api-key'];
  return known.has(key) ? `key:${key}` : req.ip;    // validate, then trust
}
```

Validate before trusting. An unvalidated header is an infinite supply of identifiers, and every unrecognised value is a brand new full bucket. Falling back to `req.ip` means an unrecognised key gets limited by IP, which is the strictest thing you can do without knowing who they are. `tests/middleware.test.js` covers this explicitly, because rotating an unknown key must not mint quota.

Prefixing with `key:` is namespacing within the identifier space, so an API key that happens to look like an IP address cannot collide with a real one.

### No identifier at all

If `identifier()` returns null, undefined, or empty string, the request passes through unlimited (`rateLimiter.js:161`) and increments `metrics.unidentified`, with a one-time warning.

Failing open on unidentifiable requests is the pragmatic choice, since the alternative is rejecting traffic you cannot classify, and unix sockets and some test harnesses legitimately have no `req.ip`. But it is a bypass if your `identifier` function has a bug, so the counter exists precisely so you can alert on it. A nonzero `unidentified` in production is a bug report.

### Identifiers are credentials

In the API key configuration, the identifier is a secret. So:

- `getStats` never returns identifiers by default. Asking for them returns SHA-256 prefixes (`memoryStore.js:177`, `redisStore.js:672`).
- The demo request logger pseudonymises client addresses by default (`demo/shared.js:73`), with `LOG_CLIENT_IPS=1` as an explicit opt-in.
- Admin routes require a bearer token compared with `crypto.timingSafeEqual` over digests (`demo/shared.js:19`). Digests first, so neither the token's length nor the position of the first mismatch leaks through timing.
- Admin routes do not mount at all when no token is configured (`demo/shared.js:37` returns null, and the caller must refuse). An unauthenticated `reset` is a complete bypass of the limiter, and an unauthenticated `stats` enumerates your clients. The admin surface of a rate limiter is part of the rate limiter.

---

## 8. Scaling, one order of magnitude at a time

The useful way to answer "how does this scale" is to walk the tiers and name what breaks first at each one.

### 100 requests per second, one server

Use the memory store. A `Map` lookup and a subtraction, roughly 0.02ms added p50 per the benchmark in the README. Redis would add a network hop for a limit that a single process can enforce exactly. The bottleneck is your handler, and the limiter is not measurable.

### 1,000 per second, three servers

Now you need Redis, not for throughput but for correctness: three memory stores enforce 3x your configured limit and the number changes when you autoscale.

Added latency is about 0.38ms p50. Redis is doing perhaps 1,000 script calls per second and is bored; a single instance handles tens of thousands. The bottleneck is still your application. What you should be doing at this tier is operational, not architectural: watch `degradedAllowed`, alert on it, and set `failOpen` deliberately per limiter rather than accepting the default everywhere.

### 10,000 per second

Redis is now doing 10,000 EVALSHA calls per second, which is well within a single instance but no longer negligible, and connection count starts to matter. Things to get right:

Connection pooling. node-redis multiplexes on one connection per client, so N app processes means N connections, not N times concurrency. Fine into the low thousands of processes.

Pipelining is not available to you here, because each request needs its answer before it can proceed. This is a real ceiling: you are bound by round trips, not by Redis CPU.

Locate Redis in the same availability zone. A cross-AZ round trip of 1 to 2ms is several times your entire current budget, and it applies to every request.

Your p99 is now dominated by Redis tail latency and by any `BGSAVE` fork pauses. Consider disabling persistence entirely on a Redis used only for rate limiting: the data is worthless after a minute, and durability is buying you nothing while `fork()` on a large heap costs you a latency spike.

### 100,000 per second

A single Redis is now a real bottleneck and a single point of failure. Two moves, in order.

Redis Cluster, which this store supports by passing `rootNodes` (`redisStore.js:344`). Buckets distribute across masters by key hash, and since `checkLimit` touches one key, it is slot-safe with no changes. Read section 6 for what cluster changes about failure behaviour, and note the administrative operations get more expensive: one round trip per master instead of one, for stats and resets.

Then, if you are still round-trip bound, stop being exact. Which brings us to:

### 1,000,000 per second

At this point the honest answer is that a centralised exact limiter is the wrong architecture, and saying so is worth more than describing a heroic version of it.

The standard move is a two-tier approximate limiter. Each server keeps a local token bucket holding a slice of the global allowance, and asks the central store only when its slice runs low, in batches. Something like:

```
per-server local bucket (in memory, no I/O)
        |
        |  when local tokens < threshold, or every N ms
        v
central store: "give me 100 tokens from the global bucket"
        |
        v
one round trip amortised over ~100 requests
```

You give up exactness. The global limit can be exceeded by roughly (batch size x server count) in the worst case, and a server that dies takes its unspent slice with it until it expires. In exchange, the common path has no network I/O at all, and the central store's load drops by two orders of magnitude. This is roughly what Google's Doorman, Envoy's rate limit service with local caching, and most large-scale commercial API gateways actually do.

The other move at this tier is to stop doing it in your application. A limiter in your Node process still costs you a TLS handshake, an HTTP parse, and an event loop slot per rejected request. Pushing obvious floods out to a CDN, a WAF, or an edge worker means the traffic never reaches a machine you pay for. Application-level limiting becomes the fine-grained layer under that coarse one, rather than the only layer.

### Summary

| Scale | Store | First bottleneck | What you change |
|---|---|---|---|
| 100/s, 1 node | memory | nothing | nothing |
| 1k/s, 3 nodes | Redis | correctness, not throughput | alert on degraded |
| 10k/s | Redis | round trips, tail latency | same-AZ, disable persistence |
| 100k/s | Redis Cluster | single instance, single point of failure | shard; admin ops get pricier |
| 1M/s | two-tier approximate | the centralised design itself | local buckets, batched refills, push to the edge |

---

## 9. Where this touches DDIA

Chapter by chapter, because the mapping is unusually direct for a project this small.

Chapter 5, Replication. Redis replication is asynchronous, so a failover can lose acknowledged writes. Here that means lost token spends and brief over-admission. The design accepts it, and section 4 explains why buying stronger guarantees would be a bad trade for this workload.

Chapter 6, Partitioning. Redis Cluster partitions by hash of the key, or of the hash tag when present. This code deliberately uses no hash tags, so buckets spread evenly, and it deliberately keeps `checkLimit` to a single key so it is slot-safe by construction. The hot key problem in section 6 is the textbook skewed workload: partitioning helps only when the load is spread across keys, and a single hammering client is one key by definition.

Chapter 7 and 9, Transactions and Consistency. The lost update in section 4 is the canonical read-modify-write race, and the Lua script is the "actually serialise it" answer rather than the optimistic-retry answer. Single-key operations on one master are linearizable in the absence of failover; across a failover they are not, and the code is honest about that rather than claiming a guarantee it does not have.

Chapter 8, Unreliable Clocks. Every clock defence in this repo comes from here. Time-of-day clocks step, NTP corrects backwards, VMs restore from snapshots, and clocks on different machines simply disagree. The two responses are the `elapsed < 0` clamp, and moving the authoritative clock into Redis so the fleet's disagreement stops mattering. The residual exposure to forward steps is documented rather than hidden, which is the DDIA-shaped move: know your assumption, state it, bound the damage.

Chapter 11, Stream Processing, and the general topic of back pressure. A rate limiter is load shedding. Note the contrast with a leaky bucket in section 2: shedding rejects excess immediately, buffering absorbs it and defers the failure. Buffering feels kinder and turns a fast 429 into a slow timeout under sustained overload, which is worse for everyone.

Chapter 12, and the end-to-end argument. The limiter is an approximation running at the edge of the system. If a number has to be exactly right, for a bill or a contract, it has to be enforced where the truth lives, in an append-only usage ledger, not in a bucket that expires. Section 2 says this about billing and it is the same principle.

Two ideas from the book that this project deliberately does not use, which is also worth being able to say:

Consensus, from chapter 9. A Raft-backed counter would give exact limits across failover. It would also multiply per-request latency by a large constant to protect against a rare event whose consequence is "the limit was briefly loose". Wrong tool.

CRDTs, from chapter 5. A grow-only counter merged across regions would let you limit without cross-region coordination, at the cost of allowing up to (regions x limit) during a partition. That is genuinely the right answer for a multi-region deployment, and this single-region design does not attempt it.

---

## 10. Interview drill

Fifteen questions, with the answer that lands and the trap next to it.

1. Why token bucket and not a sliding window?

Because it separates sustained rate from burst tolerance into two independent numbers, and no counter-based scheme does. The `api` preset is 1000 per minute sustained with capacity 200, meaning "plenty over an hour, never more than 200 back to back". State is also two numbers instead of one timestamp per request.

Trap: do not claim it is more accurate than a sliding window log. It is not. It is cheaper and more expressive.

2. What is wrong with `GET` then `SET`?

Lost update. Two servers read the same count and both spend it. The window is the network round trip, so under load it is the common case, not a rare race. Fix is one Lua script, executed atomically because Redis is single-threaded.

Trap: saying "I'd use a transaction". `MULTI` alone does not help. `WATCH` does, but converts contention into retries on exactly the hottest keys.

3. Why does the script read `TIME` from Redis instead of taking a timestamp?

Because application clocks disagree. A server three seconds fast writes a future `last_refill`, and every other server then computes negative elapsed time. Reading the clock inside the script means everyone sharing a bucket shares a clock by construction.

Bonus: `TIME` is non-deterministic, so the script calls `replicate_commands()` to switch to effect replication and keep replicas from diverging.

4. What happens when Redis goes down?

Bounded, explicit, and metered. The offline queue is disabled so commands fail instead of piling up, every call is raced against a 250ms timeout, reconnects are on a cooldown, and then `failOpen` decides: allow (default) or reject with `Retry-After: 1`. Both are counted separately, and every degraded response is flagged.

Trap: answering "it fails open" without saying it is configurable, or without mentioning that the naive client would hang every request. The hang is the interesting part.

5. Fail open or fail closed?

Depends what the limiter protects. Availability-critical public endpoints: open. Login, expensive third-party calls, anything where "no limit" means unbounded cost: closed. There is no correct default, which is why it is a required decision with visible metrics on both paths.

6. How do you choose the TTL?

It is derived, not fixed. The floor is the time for the bucket to refill fully, `capacity / refillRate`, because expiring earlier hands a throttled client a fresh bucket, which is a bypass by waiting. The ceiling stops dead clients from occupying memory. Plus the detail: rejections refresh the TTL without writing state, or a sustained attacker expires their own bucket and gets a full one.

7. Why don't rejected requests write?

The token count is a pure function of `last_refill`, so there is nothing new to store. Under a flood, almost every request is a rejection, so making that path read-mostly keeps write amplification proportional to legitimate traffic rather than to attack traffic. The `EXPIRE` still fires, for the reason in question 6.

8. Someone rotates API keys to get around this. What happens?

Depends on whether you validate. The library's answer is that the `identifier` function must validate before trusting, and fall back to IP for unknown keys, which is the strictest thing available without knowing who the caller is. There is a test for exactly this, because rotating an unrecognised key must not mint quota.

On the memory store there is a second-order problem: unbounded identifiers grow the map, which is why there is a 100,000 entry LRU bound, and why eviction grants a fresh bucket and is therefore itself a fidelity loss.

9. `X-Forwarded-For`, yes or no?

Only if you set `trust proxy` to the number of proxies you control and those proxies overwrite the header rather than appending to a client-supplied value. Otherwise it is a free bypass, one header away. Not trusting it at all is the opposite failure: every client behind the proxy shares one bucket and the first busy one locks out the rest. The library warns once when it sees the header with `trust proxy` unset, and refuses to guess.

10. Why hash over-long identifiers instead of truncating?

Truncation is a collision oracle. Everything sharing a 128-character prefix lands in one bucket, so an attacker can pick a prefix that collides with a victim and burn their quota deliberately. Hashing bounds the length with collision resistance instead.

11. What is the hot key problem here and can you shard it?

All requests for one identifier hit one key, therefore one shard, so a single hammering client concentrates load on one master while the others idle. Cluster does not help, because the hot key is the unit of partitioning. Options: split into N sub-buckets and lose precision, add a local pre-filter, or drop the flood at the edge before it reaches you. It is inherent, since exactness requires one serialisation point per counted thing.

12. This runs on 500 servers at a million requests per second. What changes?

The centralised design stops being right. Move to two-tier: each server holds a local bucket with a slice of the global allowance and refills it from the central store in batches, so the common path has no I/O. You trade exactness, up to roughly batch size times server count of overshoot, for two orders of magnitude less load on the store. Also push obvious floods to the CDN or WAF, because rejecting a request in Node still costs a TLS handshake.

13. Is this correct across a Redis failover?

No, and that is a deliberate choice. Replication is asynchronous, so a promoted replica may not have the most recent spends, and clients get tokens back. The consequence is brief over-admission, a performance event rather than a correctness violation. Consensus would fix it and would cost an order of magnitude of latency on every request to prevent a rare, cheap failure. If this were a distributed lock rather than a limiter, the answer would be different, and would need fencing tokens.

14. Two limiters on one route. What is the effective limit?

The strictest one on the path, and a request that passes through both spends a token in each. That means a global limiter mounted above a per-route one must be looser than everything below it, or the per-route limits never bind. Middleware order matters too: a limiter mounted after the routes only ever runs on 404s.

15. What would you do differently?

Section 11. The strong answers are: cost should be settled after the response so an expensive request charges more than a cheap one, tiered quotas need a tenant hierarchy rather than a flat scope, and the arithmetic being written twice (JS and Lua) is real duplication held together by equivalence tests rather than by construction.

---

## 11. What I would build next

Ordered by how much they would actually matter.

Post-hoc cost settlement. Right now `cost` is fixed per limiter and charged before the handler runs, so a query returning 10 rows costs the same as one returning 10,000. The fix is to charge one token up front and settle the difference after the response, refunding or debiting based on real work. It needs a store method to adjust a bucket without a full check, and a decision about what happens when settlement pushes a bucket negative. This is what turns a request limiter into a resource limiter, which is what you actually want in front of anything expensive.

Tenant hierarchies. A real API needs "this key is limited, and the organisation that owns it is also limited, and the plan tier sets both". Today that is N independent limiters spending N tokens per request, with no relationship between them. A proper version evaluates a chain of buckets in one script call, which is still a single round trip and still slot-safe if the keys share a hash tag. That is the one place where hash tags earn their keep, and where the current key design would need to change.

Observability that is not a counter. `store.metrics` is integers you have to poll. Production needs a histogram of decision latency, a rejection rate per scope, and a "how close to the limit is the median client" gauge, which is the one that tells you a limit is set wrong before your users do. A Prometheus exporter is a small amount of code and would replace the ad hoc `/health` and `/api/admin/stats` shape.

A shadow mode. Evaluate the limit, emit what would have happened, admit everything. Deploying a new limit blind is how you find out at 2am that your busiest legitimate customer exceeds it. This is maybe thirty lines and is the single highest ratio of value to effort on this list.

Two-tier local buckets, per section 8. Only worth building when the round-trip cost actually shows up in your latency budget, and it should arrive with the exactness trade-off written down, because the first person to see a limit exceeded will file a bug against it.

Multi-region, per section 9. Cross-region coordination on every request is not viable at 100ms of round trip. Either partition the limit per region and accept N times the global limit in the worst case, or use a CRDT counter and accept the same bound during a partition. Both are approximations, and picking one is a product decision about which inaccuracy you can live with rather than an engineering one.

Reducing the duplicated arithmetic. The token bucket exists twice, in `tokenBucket.js` and in the Lua script, held in sync by tests that assert both backends agree. Generating one from the other, or running the memory store on an embedded Lua interpreter, would remove the drift risk. Both cures are plausibly worse than the disease, which is why the tests exist instead, but it is the weakest seam in the design and it is better to name it than to have it found.
