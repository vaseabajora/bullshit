// Cloudflare port of serve.py: the static page is served as assets, /api/* lands here.
// One Durable Object holds the state, so requests run one at a time like serve.py's lock.
import { DurableObject } from 'cloudflare:workers';

const NAME = /^[a-z][a-z0-9_-]{0,15}$/;
const PIN = /^[0-9]{4}$/;
const DOING = /^[a-z0-9-]{1,16}$/;
const MAX_BODY = 2048, MAX_TEXT = 200;
const BREAKS = ['11:00', '13:00', '16:00', '18:00'];
const BREAK_MINUTES = 15;
const MAX_PRESENCE = 200, MAX_POSTS_PER_MIN = 20, MAX_CREW = 50;
const FIRST_CREW = ['victor', 'dan'];
// who may mute and remove others. Only a name that already has a PIN belongs here: whoever claims it is the admin
const ADMINS = ['alex'];
const MUTE_MINUTES = [1, 5, 15];
const MAX_BET = 20;  // cigarettes per person and pot: one pack
const KEEP_SECONDS = 7 * 24 * 3600;
const COOKIE = 'sb_session';
const SESSION_SECONDS = 400 * 24 * 3600;  // browsers cap cookies at 400 days; every page load renews it
// a name nobody used for this long is free again, so a lost browser or a forgotten PIN can't keep it forever
const CLAIM_SECONDS = 30 * 24 * 3600, NO_PIN_CLAIM_SECONDS = 24 * 3600;
const PIN_TRIES = 5, PIN_LOCK_SECONDS = 3600;  // 10000 PINs at 5 guesses an hour take months
const TOUCH_SECONDS = 3600;       // how often a session in use saves that it is (every poll would be too many writes)
const LINK_SECONDS = 600, LINK_TRIES = 5;
const MAX_SOCKETS = 200, MAX_SOCKET_MSGS_PER_MIN = 60, MAX_SOCKET_MSG = 300;
const LINK_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';  // no 0/O or 1/I/L

const json = (status, payload) => new Response(JSON.stringify(payload), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});

const cookie = (token, maxAge) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

function withCookie(res, value) {
  res.headers.append('Set-Cookie', value);
  return res;
}

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomCode() {
  return [...crypto.getRandomValues(new Uint8Array(6))].map(b => LINK_ALPHABET[b % LINK_ALPHABET.length]).join('');
}

// a fair whole number from 0 to n - 1: numbers past the last full multiple of n would favour the low ones, so they are redrawn
function randomBelow(n) {
  const limit = 2 ** 32 - 2 ** 32 % n;
  for (;;) {
    const [x] = crypto.getRandomValues(new Uint32Array(1));
    if (x < limit) return x % n;
  }
}

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ponytail: a plain salted hash; no hash protects 4 digits from someone who can read the database, the lock is what stops guessing
const hashPin = (who, pin) => sha256(`pin:${who}:${pin}`);

// the session token from the cookie, or '' when there is none
function cookieToken(request) {
  const m = /(?:^|;\s*)sb_session=([0-9a-f]{64})(?:;|$)/.exec(request.headers.get('Cookie') || '');
  return m ? m[1] : '';
}

function safeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const key = env.SMOKE_KEY || '';
    // a browser can't set headers on a WebSocket, so the socket brings the key as ?k=
    const given = request.headers.get('X-Smoke-Key') || new URL(request.url).searchParams.get('k') || '';
    if (key && !safeEqual(given, key)) return json(403, { error: 'bad key' });
    return env.SMOKE.get(env.SMOKE.idFromName('main')).fetch(request);
  },
};

export class Smoke extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.host = ctx;  // kept here as well: the tests' stand-in DurableObject doesn't set this.ctx
    // a sleeping object answers the page's keep-alive pings without waking up
    if (globalThis.WebSocketRequestResponsePair) ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.tz = env.TZ_NAME || 'UTC';
    this.presence = new Map();     // who -> check-in; transient on purpose
    this.recentPosts = new Map();  // ip -> POST times in the last minute
    // Every poll needs the same chat, crew and RSVPs, so they are read once and kept until something is written
    // (the free plan allows 5M rows read a day; uncached, a poll reads about 100). Lost when the object sleeps, which is fine.
    this.cached = null;            // { since, events, rsvp, people, bets }
    this.sessions = new Map();     // token hash -> { name ('' when unknown), seen }; cleared on login and logout
    this.sql = ctx.storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, who TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL, at REAL NOT NULL)`);
    this.sql.exec('CREATE TABLE IF NOT EXISTS users (name TEXT PRIMARY KEY, created_at REAL NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS events_kind_at ON events (kind, at)');
    // one row per logged-in browser; only the token's hash is stored. created_at is really "last used": sessionName keeps it fresh
    this.sql.exec('CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, name TEXT NOT NULL, created_at REAL NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS sessions_name ON sessions (name)');
    // a name is claimed while its PIN was used (seen) in the last CLAIM_SECONDS. Names from before PINs have no row until
    // their browser sets one; until then they are claimed while a session was used in the last NO_PIN_CLAIM_SECONDS
    this.sql.exec('CREATE TABLE IF NOT EXISTS pins (name TEXT PRIMARY KEY, hash TEXT NOT NULL, seen REAL NOT NULL, tries INTEGER NOT NULL, locked_until REAL NOT NULL)');
    // one short-lived code per name lets another device of the same person log in
    this.sql.exec('CREATE TABLE IF NOT EXISTS link_codes (name TEXT PRIMARY KEY, code TEXT NOT NULL, expires REAL NOT NULL, tries INTEGER NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS mutes (name TEXT PRIMARY KEY, until REAL NOT NULL)');
    // the pot of the next break: what each person has in it, and when it is drawn
    this.sql.exec('CREATE TABLE IF NOT EXISTS bets (name TEXT PRIMARY KEY, cigs INTEGER NOT NULL, draw_at REAL NOT NULL)');
    if (!this.sql.exec('SELECT 1 FROM users LIMIT 1').toArray().length)
      for (const name of FIRST_CREW) this.sql.exec('INSERT INTO users (name, created_at) VALUES (?, ?)', name, Date.now() / 1000);
    this.sql.exec('DELETE FROM events WHERE at < ?', Date.now() / 1000 - KEEP_SECONDS);
    // when each name's last socket closed, for "seen 5m ago"; written once per disconnect, never per message
    this.sql.exec('CREATE TABLE IF NOT EXISTS seen (name TEXT PRIMARY KEY, at REAL NOT NULL)');
    this.lastSeen = new Map(this.sql.exec('SELECT name, at FROM seen').toArray().map(r => [r.name, r.at]));
  }

  // ---------- live updates: every open page holds one WebSocket; the object sleeps between messages ----------
  sockets() {
    return (this.host.getWebSockets?.() ?? []).filter(ws => ws.readyState === 1);  // 1: open; a closing one isn't "here"
  }

  broadcast() {
    const sockets = this.sockets();
    if (!sockets.length) return;
    const msg = JSON.stringify({ t: 'state', ...this.snapshot() });
    for (const ws of sockets) try { ws.send(msg); } catch { }
  }

  openSocket(who) {
    if (this.sockets().length >= MAX_SOCKETS) return json(503, { error: 'too many connections' });
    const { 0: client, 1: server } = new WebSocketPair();
    this.host.acceptWebSocket(server);
    server.serializeAttachment({ who, typing: false, away: false, doing: '', n: 0, since: Date.now() });
    this.broadcast();  // the new page gets the state, everyone else sees it arrive
    return new Response(null, { status: 101, webSocket: client });
  }

  // the page sends { t: 'presence', typing, away, doing } only when one of them changes
  webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_SOCKET_MSG) return;
    const a = ws.deserializeAttachment();
    if (!a) return;
    const now = Date.now();
    if (now - a.since > 60000) { a.n = 0; a.since = now; }
    if (++a.n > MAX_SOCKET_MSGS_PER_MIN) return ws.serializeAttachment(a);
    let m;
    try { m = JSON.parse(message); } catch { return ws.serializeAttachment(a); }
    if (!a.who || !m || m.t !== 'presence') return ws.serializeAttachment(a);  // guests watch, they don't show up
    const doing = typeof m.doing === 'string' && DOING.test(m.doing) ? m.doing : '';
    const changed = a.typing !== (m.typing === true) || a.away !== (m.away === true) || a.doing !== doing;
    Object.assign(a, { typing: m.typing === true, away: m.away === true, doing });
    ws.serializeAttachment(a);
    if (changed) this.broadcast();
  }

  webSocketClose(ws) {
    try { ws.close(1000); } catch { }
    const a = ws.deserializeAttachment();
    if (a && a.who) {
      const now = Date.now() / 1000;
      this.lastSeen.set(a.who, now);
      this.sql.exec('INSERT OR REPLACE INTO seen (name, at) VALUES (?, ?)', a.who, now);
    }
    this.broadcast();
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  addEvent(who, kind, value) {
    this.sql.exec('INSERT INTO events (who, kind, value, at) VALUES (?, ?, ?, ?)', who, kind, value, Date.now() / 1000);
    this.cached = null;
  }

  // when the last break ended and when the next one starts, in seconds
  breakTimes(nowMs) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
      timeZone: this.tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    }).formatToParts(nowMs).map(x => [x.type, +x.value]));
    const wallNow = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const offset = Math.round((wallNow - nowMs) / 60000) * 60000;  // tz offset at "now"
    const starts = [];
    for (const day of [-1, 0, 1]) for (const b of BREAKS) {
      const [h, m] = b.split(':').map(Number);
      starts.push(Date.UTC(p.year, p.month - 1, p.day + day, h, m) - offset);
    }
    const ends = starts.map(s => s + BREAK_MINUTES * 60000);
    return { ended: Math.max(...ends.filter(e => e <= nowMs)) / 1000, next: Math.min(...starts.filter(s => s > nowMs)) / 1000 };
  }

  // ---------- the pot: everyone bets cigarettes until the next break starts, then one of them gets all of it ----------
  // sets what `who` has in the pot; 0 takes it back
  bet(who, cigs) {
    this.draw();  // a pot whose break has started goes first, so a late bet can't join it
    const before = this.sql.exec('SELECT cigs FROM bets WHERE name = ?', who).toArray()[0]?.cigs ?? 0;
    if (cigs === before) return;
    const { next } = this.breakTimes(Date.now());
    if (cigs) this.sql.exec('INSERT OR REPLACE INTO bets (name, cigs, draw_at) VALUES (?, ?, ?)', who, cigs, next);
    else this.sql.exec('DELETE FROM bets WHERE name = ?', who);
    this.host.storage.setAlarm(next * 1000);
    this.addEvent(who, 'bet', String(cigs));
  }

  // Every cigarette is one ticket, so a chance to win is exactly a share of the pot. The event's `who` is the winner and
  // its value what everyone had in. Someone alone in the pot wins their own cigarettes back.
  draw(early = false) {
    const bets = this.sql.exec('SELECT name, cigs, draw_at FROM bets ORDER BY rowid').toArray();
    if (!bets.length || !(early || bets.some(b => b.draw_at <= Date.now() / 1000))) return;
    let ticket = randomBelow(bets.reduce((sum, b) => sum + b.cigs, 0));
    const winner = bets.find(b => (ticket -= b.cigs) < 0).name;
    this.sql.exec('DELETE FROM bets');
    this.addEvent(winner, 'draw', JSON.stringify(Object.fromEntries(bets.map(b => [b.name, b.cigs]))));
  }

  // the runtime wakes the object for this when the break starts
  async alarm() {
    this.draw();
    const left = this.sql.exec('SELECT MIN(draw_at) AS at FROM bets').toArray()[0].at;
    if (left) await this.host.storage.setAlarm(left * 1000);  // woken too early, or for a pot that was drawn already
    this.broadcast();
  }

  // presence comes from the session, so nobody can show up as someone else
  checkIn(who, q) {
    if (!who) return false;
    const doing = q.get('doing') || '';
    const before = this.presence.get(who);
    const next = { seen: Date.now() / 1000, typing: q.get('typing') === '1', away: q.get('away') === '1', doing: DOING.test(doing) ? doing : '' };
    this.presence.delete(who);
    this.presence.set(who, next);
    if (this.presence.size > MAX_PRESENCE) this.presence.delete(this.presence.keys().next().value);  // oldest check-in
    // returns whether pages on a socket should hear about it (polling is the fallback, e.g. behind a proxy without WebSockets)
    return !before || before.typing !== next.typing || before.away !== next.away || before.doing !== next.doing;
  }

  isRateLimited(ip) {
    const now = Date.now() / 1000;
    const times = (this.recentPosts.get(ip) || []).filter(t => now - t < 60);
    const limited = times.length >= MAX_POSTS_PER_MIN;
    this.recentPosts.delete(ip);
    this.recentPosts.set(ip, limited ? times : [...times, now]);
    if (this.recentPosts.size > MAX_PRESENCE) this.recentPosts.delete(this.recentPosts.keys().next().value);
    return limited;
  }

  snapshot() {
    // An answer counts for the next break, so only answers after the previous break ended are current.
    const { ended: since, next } = this.breakTimes(Date.now());
    if (!this.cached || this.cached.since !== since) {
      const events = this.sql.exec('SELECT id, who, kind, value, at FROM events ORDER BY id DESC LIMIT 50').toArray().reverse();
      const rsvp = {};
      for (const r of this.sql.exec("SELECT who, value FROM events WHERE kind = 'rsvp' AND at >= ? ORDER BY id", since))
        rsvp[r.who] = r.value;
      const people = this.sql.exec('SELECT name FROM users ORDER BY rowid LIMIT ?', MAX_CREW).toArray().map(r => r.name);
      const bets = Object.fromEntries(this.sql.exec('SELECT name, cigs FROM bets ORDER BY rowid').toArray().map(b => [b.name, b.cigs]));
      this.cached = { since, events, rsvp, people, bets };
    }
    const { events, rsvp, people, bets } = this.cached;
    const now = Date.now() / 1000, presence = {};
    for (const [who, at] of this.lastSeen) presence[who] = { ago: Math.floor(now - at), left: true, typing: false, away: false, doing: '' };  // their last page closed
    for (const [who, p] of this.presence) presence[who] = { ago: Math.floor(now - p.seen), typing: p.typing, away: p.away, doing: p.doing };
    // an open socket means here right now; with several tabs: away only if all are, typing or busy if any is
    const live = {};
    for (const ws of this.sockets()) {
      const a = ws.deserializeAttachment();
      if (!a || !a.who) continue;
      const l = live[a.who] ??= { ago: 0, live: true, typing: false, away: true, doing: '' };
      l.typing ||= a.typing;
      l.away &&= a.away;
      l.doing ||= a.doing;
    }
    Object.assign(presence, live);
    return { breaks: BREAKS, break_minutes: BREAK_MINUTES, people, rsvp, presence, events, pot: { draw_at: next, bets } };
  }

  sessionName(tokenHash) {
    if (!tokenHash) return '';
    let session = this.sessions.get(tokenHash);
    if (!session) {
      session = this.sql.exec('SELECT name, created_at AS seen FROM sessions WHERE token_hash = ?', tokenHash).toArray()[0] || { name: '', seen: 0 };
      if (this.sessions.size >= 1000) this.sessions.clear();  // made-up cookies can't grow it without bound
      this.sessions.set(tokenHash, session);
    }
    const now = Date.now() / 1000;
    if (session.name && now - session.seen > TOUCH_SECONDS) {
      this.sql.exec('UPDATE sessions SET created_at = ? WHERE token_hash = ?', now, tokenHash);
      this.sql.exec('UPDATE pins SET seen = ? WHERE name = ?', now, session.name);
      session.seen = now;
    }
    return session.name;
  }

  savePin(who, hash) {
    this.sql.exec('INSERT OR REPLACE INTO pins (name, hash, seen, tries, locked_until) VALUES (?, ?, ?, 0, 0)', who, hash, Date.now() / 1000);
  }

  // Claims `who` for this browser. A free name needs a new PIN; a claimed one its PIN or a code from `link` on a device that has it.
  // Everything after the hashing runs without an await, so two browsers can't both claim the same free name.
  async login(data, token, tokenHash) {
    const who = String(data.who ?? '').toLowerCase();
    if (!NAME.test(who)) return json(400, { error: 'bad name' });
    const pin = String(data.pin ?? ''), pinHash = PIN.test(pin) ? await hashPin(who, pin) : '';
    const fresh = randomToken(), freshHash = await sha256(fresh);  // hashed up front: no await below this line
    const now = Date.now() / 1000;
    const current = this.sessionName(tokenHash);
    const saved = this.sql.exec('SELECT hash, seen, tries, locked_until FROM pins WHERE name = ?', who).toArray()[0];
    const admin = ADMINS.includes(who);  // the page shows the admin commands only then
    if (current === who) return withCookie(json(200, { ...this.snapshot(), pin: !!saved, admin }), cookie(token, SESSION_SECONDS));  // renews the cookie
    const claimed = saved ? admin || saved.seen > now - CLAIM_SECONDS  // an admin's name never becomes free
      : this.sql.exec('SELECT 1 FROM sessions WHERE name = ? AND created_at > ? LIMIT 1', who, now - NO_PIN_CLAIM_SECONDS).toArray().length > 0;
    const code = String(data.code ?? '').trim().toUpperCase();
    if (!claimed) {
      if (!pinHash) return json(409, { error: 'pick a pin' });
      this.sql.exec('DELETE FROM sessions WHERE name = ?', who);  // only idle ones are left: log them out
      this.savePin(who, pinHash);
    } else if (code) {
      const link = this.sql.exec('SELECT code, expires, tries FROM link_codes WHERE name = ?', who).toArray()[0];
      if (!link || link.expires < now || !safeEqual(code, link.code)) {
        if (link && link.tries + 1 >= LINK_TRIES) this.sql.exec('DELETE FROM link_codes WHERE name = ?', who);
        else if (link) this.sql.exec('UPDATE link_codes SET tries = tries + 1 WHERE name = ?', who);
        return json(403, { error: 'bad code' });
      }
      this.sql.exec('DELETE FROM link_codes WHERE name = ?', who);
    } else {
      if (!saved) return json(409, { error: 'name taken' });
      if (!pin) return json(409, { error: 'pin needed' });
      if (saved.locked_until > now) return json(429, { error: 'pin locked' });
      if (!safeEqual(pinHash, saved.hash)) {
        const lock = saved.tries + 1 >= PIN_TRIES;
        this.sql.exec('UPDATE pins SET tries = ?, locked_until = ? WHERE name = ?', lock ? 0 : saved.tries + 1, lock ? now + PIN_LOCK_SECONDS : 0, who);
        return json(403, { error: 'wrong pin' });
      }
      this.savePin(who, pinHash);  // resets the tries
    }
    if (current) this.sql.exec('DELETE FROM sessions WHERE token_hash = ?', tokenHash);  // switching names logs the old one out
    this.sql.exec('INSERT INTO sessions (token_hash, name, created_at) VALUES (?, ?, ?)', freshHash, who, now);
    this.sql.exec('INSERT OR IGNORE INTO users (name, created_at) VALUES (?, ?)', who, now);
    this.sessions.clear();
    this.cached = null;  // a new name joins the crew
    return withCookie(json(200, { ...this.snapshot(), pin: !claimed || !!saved, admin }), cookie(fresh, SESSION_SECONDS));
  }

  // what admins can do to others; returns the error, or null when it worked
  moderate(path, who, data) {
    if (!ADMINS.includes(who)) return json(403, { error: 'admins only' });
    const to = String(data.to ?? '').toLowerCase();
    if (!this.sql.exec('SELECT 1 FROM users WHERE name = ?', to).toArray().length) return json(404, { error: 'no such user' });
    if (ADMINS.includes(to)) return json(400, { error: 'is an admin' });
    if (path === '/api/mute') {
      if (!MUTE_MINUTES.includes(data.minutes)) return json(400, { error: 'minutes must be 1, 5 or 15' });
      this.sql.exec('INSERT OR REPLACE INTO mutes (name, until) VALUES (?, ?)', to, Date.now() / 1000 + data.minutes * 60);
      this.addEvent(who, 'mute', `${to} ${data.minutes}`);
      return null;
    }
    // the chat keeps what they said, and a mute outlives the removal, so coming back doesn't end it
    for (const table of ['users', 'pins', 'sessions', 'link_codes', 'seen', 'bets']) this.sql.exec(`DELETE FROM ${table} WHERE name = ?`, to);
    this.sql.exec("DELETE FROM events WHERE who = ? AND kind = 'rsvp'", to);
    this.sessions.clear();
    this.lastSeen.delete(to);
    this.presence.delete(to);
    this.addEvent(who, 'remove', to);
    // their open pages turn into guests (so closing doesn't save a "seen"), hear about it, then reconnect without the name
    const pages = this.sockets().filter(ws => ws.deserializeAttachment()?.who === to);
    for (const ws of pages) ws.serializeAttachment({ ...ws.deserializeAttachment(), who: '' });
    this.broadcast();
    for (const ws of pages) try { ws.close(4001, 'removed'); } catch { }
    return null;
  }

  apply(path, who, data) {
    if (path === '/api/link') {
      const code = randomCode();
      this.sql.exec('INSERT OR REPLACE INTO link_codes (name, code, expires, tries) VALUES (?, ?, ?, 0)', who, code, Date.now() / 1000 + LINK_SECONDS);
      return json(200, { code, expires_in: LINK_SECONDS });
    }
    if (path === '/api/say' || path === '/api/poke') {
      const left = (this.sql.exec('SELECT until FROM mutes WHERE name = ?', who).toArray()[0]?.until ?? 0) - Date.now() / 1000;
      if (left > 0) return json(403, { error: 'muted', seconds: Math.ceil(left) });
    }
    if (path === '/api/rsvp') {
      if (data.answer !== 'yes' && data.answer !== 'no') return json(400, { error: 'answer must be yes or no' });
      this.addEvent(who, 'rsvp', data.answer);
    } else if (path === '/api/say') {
      const text = String(data.text ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, MAX_TEXT);
      if (!text) return json(400, { error: 'empty message' });
      this.addEvent(who, 'say', text);
    } else if (path === '/api/poke') {
      const to = String(data.to ?? '').toLowerCase();
      if (!NAME.test(to)) return json(400, { error: 'bad name' });
      this.addEvent(who, 'poke', to);
    } else if (path === '/api/bet') {
      if (!Number.isInteger(data.cigs) || data.cigs < 0 || data.cigs > MAX_BET) return json(400, { error: 'bad bet' });
      this.bet(who, data.cigs);
    } else if (path === '/api/draw') {  // before the break starts; drawing early changes nobody's chances
      const { bets } = this.snapshot().pot;
      if (!Object.hasOwn(bets, who) || Object.keys(bets).length < 2) return json(409, { error: 'pot not ready' });
      this.draw(true);
    } else if (path === '/api/mute' || path === '/api/remove') {
      const error = this.moderate(path, who, data);
      if (error) return error;
    } else return json(404, { error: 'not found' });
    return json(200, this.snapshot());
  }

  async fetch(request) {
    const url = new URL(request.url);
    const token = cookieToken(request);
    const tokenHash = token ? await sha256(token) : '';
    if (request.method === 'GET') {
      if (url.pathname === '/api/ws') {
        if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'websocket only' });
        return this.openSocket(this.sessionName(tokenHash));  // the name is fixed for the socket's life; the page reconnects after login
      }
      if (url.pathname !== '/api/state') return json(404, { error: 'not found' });
      if (this.checkIn(this.sessionName(tokenHash), url.searchParams)) this.broadcast();
      return json(200, this.snapshot());
    }
    if (request.method !== 'POST') return json(405, { error: 'method not allowed' });
    const body = await request.text();
    if (new TextEncoder().encode(body).length > MAX_BODY) return json(413, { error: 'body too large' });
    let data;
    try { data = body ? JSON.parse(body) : {}; } catch { return json(400, { error: 'bad json' }); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return json(400, { error: 'bad json' });
    if (this.isRateLimited(request.headers.get('CF-Connecting-IP') || 'unknown')) return json(429, { error: 'slow down' });
    if (url.pathname === '/api/login') {
      const res = await this.login(data, token, tokenHash);
      if (res.ok) this.broadcast();  // a new name may have joined the crew
      return res;
    }
    if (url.pathname === '/api/logout') {
      // every browser with this name, so a login nobody can reach any more can't keep it claimed
      const name = this.sessionName(tokenHash);
      this.sql.exec('DELETE FROM sessions WHERE name = ?', name);
      this.sessions.clear();
      // their open pages are logged out too: closing makes them reconnect as guests
      if (name) for (const ws of this.sockets()) if (ws.deserializeAttachment()?.who === name) try { ws.close(4001, 'logged out'); } catch { }
      this.broadcast();
      return withCookie(json(200, this.snapshot()), cookie('', 0));
    }
    // writes act as the session's name; a `who` in the body is ignored (serve.py still reads it)
    const who = this.sessionName(tokenHash);
    if (!who) return json(401, { error: 'login first' });
    if (url.pathname === '/api/pin') {  // no old PIN needed: a logged-in browser is how a forgotten one gets replaced
      const pin = String(data.pin ?? '');
      if (!PIN.test(pin)) return json(400, { error: 'a PIN is 4 digits' });
      this.savePin(who, await hashPin(who, pin));
      return json(200, { pin: true });
    }
    const res = this.apply(url.pathname, who, data);
    if (res.ok && url.pathname !== '/api/link') this.broadcast();
    return res;
  }
}
