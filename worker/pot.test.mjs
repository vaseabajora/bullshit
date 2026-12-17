// Checks the cigarette pot: who can bet, when it is drawn, and that a chance to win is a share of the pot.
// Needs Node 22.13+ (node:sqlite): node worker/pot.test.mjs
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
  .replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject {}');
const { Smoke } = await import('data:text/javascript,' + encodeURIComponent(source));

const HOUR = 3600 * 1000, at = (h, m = 0) => Date.UTC(2026, 0, 5, h, m);  // breaks are at 11, 13, 16 and 18, here in UTC
let now = at(9);
Date.now = () => now;
const db = new DatabaseSync(':memory:');
const sql = { exec: (q, ...args) => { const rows = db.prepare(q).all(...args); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } };
let alarm = null;
const page = { readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, deserializeAttachment: () => ({ who: '' }) };  // an open page
const start = () => new Smoke({ storage: { sql, setAlarm: t => { alarm = t; } }, getWebSockets: () => [page] }, {});
let smoke = start();

// what the runtime does when the time set with setAlarm comes
async function ring() { now = alarm; alarm = null; await smoke.alarm(); }

async function person(name) {
  let cookie = '';
  const post = async (path, body) => {
    now += 4000;  // below the limit of 20 posts a minute
    const res = await smoke.fetch(new Request('https://x' + path, { method: 'POST', headers: { Cookie: cookie }, body: JSON.stringify(body) }));
    cookie = res.headers.get('Set-Cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, ...await res.json() };
  };
  if (name) assert.equal((await post('/api/login', { who: name, pin: '1234' })).status, 200);
  return { post, bet: cigs => post('/api/bet', { cigs }), draw: () => post('/api/draw', {}) };
}
const pot = () => smoke.snapshot().pot.bets;
const last = () => { const e = smoke.snapshot().events.at(-1); return { who: e.who, kind: e.kind, bets: e.kind === 'draw' ? JSON.parse(e.value) : e.value }; };

const alex = await person('alex'), dan = await person('dan'), eve = await person('eve'), guest = await person();

// a bet is 0 to 20 whole cigarettes from someone logged in; a new one replaces the old, 0 takes it back
assert.equal((await guest.bet(1)).status, 401);
for (const cigs of [-1, 21, 1.5, '5', null, undefined]) assert.equal((await dan.bet(cigs)).error, 'bad bet', String(cigs));
assert.deepEqual(pot(), {});
const placed = await dan.bet(5);
assert.deepEqual([placed.status, placed.pot], [200, { draw_at: at(11) / 1000, bets: { dan: 5 } }]);
assert.equal(alarm, at(11), 'woken when the break starts');
await dan.bet(3);
assert.deepEqual(pot(), { dan: 3 });
const events = smoke.snapshot().events.length;
await dan.bet(3);
assert.equal(smoke.snapshot().events.length, events, 'the same bet again is no news');
await dan.bet(0);
assert.deepEqual([pot(), last()], [{}, { who: 'dan', kind: 'bet', bets: '0' }]);

// drawing early takes two bettors, one of them you
await dan.bet(3);
assert.equal((await dan.draw()).error, 'pot not ready', 'alone');
await alex.bet(7);
assert.equal((await eve.draw()).error, 'pot not ready', 'not in it');
assert.deepEqual(pot(), { dan: 3, alex: 7 });
assert.equal((await dan.draw()).status, 200);
assert.deepEqual([last().kind, last().bets, pot()], ['draw', { dan: 3, alex: 7 }, {}]);

// one cigarette is one ticket: of the 10 random numbers, 3 pick dan and 7 alex. Numbers that would favour the low ones are redrawn
const random = crypto.getRandomValues;
async function winnerFor(...numbers) {
  await dan.bet(3);
  await alex.bet(7);
  crypto.getRandomValues = a => { a[0] = numbers.shift(); return a; };
  await dan.draw();
  crypto.getRandomValues = random;
  assert.equal(numbers.length, 0);
  now -= 12000;
  smoke.recentPosts.clear();
  return last().who;
}
const winners = [];
for (let n = 0; n < 10; n++) winners.push(await winnerFor(n));
assert.deepEqual(winners, [...Array(3).fill('dan'), ...Array(7).fill('alex')]);
assert.equal(await winnerFor(2 ** 32 - 1, 2), 'dan', '4294967295 is past the last full 10');

// the break's start draws what is in, also after the object was asleep; the next bet is for the next break
await dan.bet(1);
await eve.bet(20);
smoke = start();
assert.deepEqual(pot(), { dan: 1, eve: 20 });
await ring();
assert.deepEqual([last().kind, last().bets, pot()], ['draw', { dan: 1, eve: 20 }, {}]);
assert.deepEqual([page.sent.at(-1).events.at(-1).kind, page.sent.at(-1).pot.bets], ['draw', {}], 'open pages hear about it at once');
assert.equal((await dan.bet(2)).pot.draw_at, at(13) / 1000, 'during the break, for the one after it');
assert.equal(alarm, at(13));

// an alarm that comes too early draws nothing and is set again
now = at(12);
await smoke.alarm();
assert.deepEqual([pot(), alarm], [{ dan: 2 }, at(13)]);

// a bet that beats a late alarm doesn't join the pot that is due; someone alone in it gets their own back
now = at(13);
const late = await eve.bet(4);
assert.deepEqual(late.events.slice(-2).map(e => [e.who, e.kind, e.value]), [['dan', 'draw', '{"dan":2}'], ['eve', 'bet', '4']]);
assert.deepEqual(late.pot, { draw_at: at(16) / 1000, bets: { eve: 4 } });

// after the last break the pot is for tomorrow's first
now = at(19);
await smoke.alarm();
assert.equal((await dan.bet(1)).pot.draw_at, at(11) / 1000 + 24 * HOUR / 1000);

// someone removed from the crew can't win
await eve.bet(9);
assert.equal((await alex.post('/api/remove', { to: 'eve' })).status, 200);
assert.deepEqual(pot(), { dan: 1 });
console.log('pot ok');
