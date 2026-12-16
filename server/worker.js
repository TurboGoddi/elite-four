// The server for Elite Four. It keeps one account and that account's teams, matches, notes, pictures and colors,
// and passes every change on to the other devices that are signed in.
//
// It can't read any of it. Everything arrives already locked with a key that only signed-in devices have. The password never comes
// here either: devices send a proof made from it, and the server keeps only a fingerprint of that proof.
import { DurableObject } from 'cloudflare:workers';

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') === 'websocket') return env.HOME.getByName('home').fetch(request);
    return new Response('The Elite Four server is running.\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
};

const PAGE = 500000, BIGGEST = 1500000, MOST = 100, HOUR = 3600000;
const hex = bytes => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
const print = async text => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
const form = m => /^[\p{L}\p{M}\p{N}._@+-]{3,60}$/u.test(m.user) && m.user === m.user.toLowerCase() && /^[0-9a-f]{64}$/.test(m.auth) && typeof m.wrap === 'string' && m.wrap.length < 200;

export class Home extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Every saved record has a number, and a change gives it a new, higher one. "Everything after number 41" is all a device has to ask for.
    this.sql.exec('CREATE TABLE IF NOT EXISTS rec (n INTEGER PRIMARY KEY, d TEXT NOT NULL UNIQUE, b TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS info (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS dev (h TEXT PRIMARY KEY, id TEXT NOT NULL, made INTEGER NOT NULL, seen INTEGER NOT NULL)'); // signed-in devices
    this.sql.exec('CREATE TABLE IF NOT EXISTS fail (who TEXT PRIMARY KEY, n INTEGER NOT NULL, t INTEGER NOT NULL)'); // wrong passwords, kept for an hour
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // For the owner, if the password and every device are lost: giving RESET a new value in Cloudflare empties the server.
    if (env.RESET && env.RESET !== this.get('reset')) { this.empty(); this.sql.exec('DELETE FROM info'); this.set('reset', env.RESET); }
  }

  get(k) { return this.sql.exec('SELECT v FROM info WHERE k = ?', k).toArray()[0]?.v ?? null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO info (k, v) VALUES (?, ?)', k, String(v)); }
  empty() { for (const t of ['rec', 'dev', 'fail']) this.sql.exec('DELETE FROM ' + t); this.sql.exec("DELETE FROM info WHERE k IN ('owner', 'set', 'acct')"); }
  last() { return this.sql.exec('SELECT MAX(n) AS n FROM rec').one().n || 0; }
  say(ws, message) { try { ws.send(JSON.stringify(message)); } catch { /* that device just left */ } }
  off(ws) { try { ws.serializeAttachment({ ...ws.deserializeAttachment(), in: false }); } catch { /* already gone */ } } // nothing that is still on its way counts
  no(ws, why, more) { this.say(ws, { t: 'no', why, ...more }); this.off(ws); ws.close(4403, why); }
  count() { return this.sql.exec('SELECT COUNT(*) AS n FROM dev').one().n; }
  counted(ws) { for (const x of this.rest(ws)) this.say(x, { t: 'devices', n: this.count() }); }
  rest(ws) { const id = ws.deserializeAttachment()?.id; return this.ctx.getWebSockets().filter(x => { const a = x.deserializeAttachment(); return a?.in && a.id !== id; }); }

  async fetch(request) {
    // Anyone who connected and never signed in is shown out when the next one comes.
    for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (!a?.in && Date.now() - (a?.t || 0) > 60000) ws.close(4401, 'not signed in'); }
    const ip = request.headers.get('CF-Connecting-IP') || '', place = ip.includes(':') ? ip.split(':').slice(0, 3).join(':') : ip;
    if (!this.get('salt')) this.set('salt', crypto.randomUUID());
    const who = (await print(this.get('salt') + place)).slice(0, 24), [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours);
    ours.serializeAttachment({ id: crypto.randomUUID(), t: Date.now(), in: false, who });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  async webSocketMessage(ws, text) {
    let m; try { m = JSON.parse(text); } catch { return ws.close(4400, 'not understood'); }
    const me = ws.deserializeAttachment() || {}, owner = this.get('owner');
    if (m?.t === 'hi') return this.say(ws, { t: 'hi', account: owner === 'account', code: !!owner && owner !== 'account' });
    if (m?.t === 'in') return m.token ? this.back(ws, m) : this.code(ws, m);
    if (m?.t === 'login') return this.login(ws, m);
    if (m?.t === 'make') return this.make(ws, m);
    if (!me.in) return ws.close(4401, 'not signed in');
    if (m.t === 'put') return this.save(ws, m);
    if (m.t === 'account') return this.turn(ws, m);
    if (m.t === 'pass') return this.pass(ws, m);
    if (m.t === 'others') return this.others(ws);
    if (m.t === 'bye') { this.sql.exec('DELETE FROM dev WHERE id = ?', me.dev || ''); this.off(ws); this.counted(ws); return ws.close(1000, 'signed out'); }
    if (m.t === 'end') return this.end(ws);
  }
  webSocketClose(ws, code) { try { ws.close(code >= 3000 || code === 1000 ? code : 1000); } catch { /* already closed */ } }
  webSocketError() { }

  /* ---------- getting in ---------- */
  // Each device gets a pass of its own, so it can be signed out by itself. Only a fingerprint of the pass is kept.
  async newPass() { const token = hex(crypto.getRandomValues(new Uint8Array(32))); return { token, h: await print(token) }; }
  letIn(ws, { token, h }) {
    const id = crypto.randomUUID(), now = Date.now();
    this.sql.exec('DELETE FROM dev WHERE seen < ?', now - 400 * 24 * HOUR);
    this.sql.exec('INSERT INTO dev (h, id, made, seen) VALUES (?, ?, ?, ?)', h, id, now, now);
    ws.serializeAttachment({ ...ws.deserializeAttachment(), in: true, dev: id }); this.counted(ws);
    return token;
  }
  async back(ws, m) {
    const h = await print(String(m.token)), d = this.sql.exec('SELECT id FROM dev WHERE h = ?', h).toArray()[0];
    if (!d) return this.no(ws, this.get('owner') === 'account' ? 'out' : 'gone');
    this.sql.exec('UPDATE dev SET seen = ? WHERE h = ?', Date.now(), h);
    ws.serializeAttachment({ ...ws.deserializeAttachment(), in: true, dev: d.id });
    this.catchUp(ws, m);
  }
  // Ten wrong tries from one place, or a thousand from everywhere, and nobody gets to guess for a quarter of an hour. Signed-in devices don't notice.
  wait(who) {
    const now = Date.now(); this.sql.exec('DELETE FROM fail WHERE t < ?', now - HOUR);
    const one = this.sql.exec('SELECT n, t FROM fail WHERE who = ?', who).toArray()[0], all = this.sql.exec('SELECT SUM(n) AS n, MAX(t) AS t FROM fail').one();
    const t = all.n >= 1000 ? all.t : one?.n >= 10 ? one.t : 0; return t ? Math.max(0, Math.ceil((t + HOUR / 4 - now) / 60000)) : 0;
  }
  async login(ws, m) {
    const check = await print(String(m.auth)), pass = await this.newPass(); // from here on nothing else can come in between
    const { who } = ws.deserializeAttachment(), min = this.wait(who); if (min) return this.no(ws, 'wait', { min });
    const a = JSON.parse(this.get('acct') || 'null'); if (!a) return this.no(ws, 'free');
    if (m.user !== a.user || check !== a.check) {
      this.sql.exec('INSERT INTO fail (who, n, t) VALUES (?, 1, ?) ON CONFLICT (who) DO UPDATE SET n = n + 1, t = excluded.t', who, Date.now()); return this.no(ws, 'wrong');
    }
    this.sql.exec('DELETE FROM fail WHERE who = ?', who);
    this.say(ws, { t: 'me', token: this.letIn(ws, pass), wrap: a.wrap }); this.catchUp(ws, m);
  }
  // There is room for one account. Whoever makes it owns the server.
  async make(ws, m) {
    if (!form(m)) return ws.close(4400, 'not understood'); const check = await print(m.auth), pass = await this.newPass(); if (this.get('owner')) return this.no(ws, 'taken');
    this.empty(); this.set('acct', JSON.stringify({ user: m.user, check, wrap: m.wrap, made: Date.now() })); this.set('owner', 'account'); this.set('set', crypto.randomUUID());
    this.say(ws, { t: 'me', token: this.letIn(ws, pass) }); this.catchUp(ws, m);
  }
  // Before accounts, devices signed in with a key made from a shared code. They still can, until one of them turns it into an account.
  async code(ws, m) {
    if (typeof m.key !== 'string' || m.key.length < 32 || m.key.length > 200) return ws.close(4400, 'not understood');
    const who = await print(m.key), owner = this.get('owner'); if (owner === 'account') return this.no(ws, 'account');
    if (this.get('ended ' + who)) return this.no(ws, 'ended');
    if (!owner) { if (!m.make) return this.no(ws, 'empty'); this.set('owner', who); this.set('set', crypto.randomUUID()); } else if (owner !== who) return this.no(ws, 'taken');
    ws.serializeAttachment({ ...ws.deserializeAttachment(), in: true }); this.catchUp(ws, m);
  }
  async turn(ws, m) {
    if (!form(m)) return ws.close(4400, 'not understood'); const check = await print(m.auth), pass = await this.newPass(); if (this.get('owner') === 'account') return this.no(ws, 'account');
    const others = this.rest(ws); for (const x of others) this.no(x, 'account'); this.set('acct', JSON.stringify({ user: m.user, check, wrap: m.wrap, made: Date.now() })); this.set('owner', 'account');
    this.say(ws, { t: 'me', token: this.letIn(ws, pass) });
  }

  /* ---------- the account itself ---------- */
  async pass(ws, m) {
    const check = await print(String(m.auth)), a = JSON.parse(this.get('acct') || 'null'); if (!a || !form({ ...m, user: a.user })) return ws.close(4400, 'not understood');
    this.set('acct', JSON.stringify({ ...a, check, wrap: m.wrap })); this.say(ws, { t: 'done', of: 'pass' });
  }
  others(ws) {
    const { dev } = ws.deserializeAttachment(); this.sql.exec('DELETE FROM dev WHERE id != ?', dev || ''); for (const x of this.rest(ws)) this.no(x, 'out'); this.say(ws, { t: 'done', of: 'others' });
  }
  // The account goes, with everything in it. Every device is told, and the server is free again.
  end(ws) {
    const others = this.rest(ws), owner = this.get('owner'), account = owner === 'account';
    this.ctx.storage.transactionSync(() => { this.empty(); if (!account) this.set('ended ' + owner, Date.now()); });
    for (const x of [ws, ...others]) { this.say(x, account && x !== ws ? { t: 'no', why: 'gone' } : { t: 'ended' }); this.off(x); x.close(1000, 'ended'); }
  }

  /* ---------- the records ---------- */
  // Brings a device up to date from where it left off, or from the start if it last saw another copy.
  catchUp(ws, m) {
    const set = this.get('set'), from = m.set === set && m.after > 0 ? m.after : 0;
    this.say(ws, { t: 'in', set, devices: this.count() }); let list = [], size = 0;
    for (const r of this.sql.exec('SELECT n, d, b FROM rec WHERE n > ? ORDER BY n', from)) {
      list.push(r); size += r.b.length;
      if (size > PAGE) { this.say(ws, { t: 'all', list, more: true }); list = []; size = 0; }
    }
    this.say(ws, { t: 'all', list });
  }
  save(ws, m) {
    const ok = x => x && /^[0-9a-f]{32}$/.test(x.d) && typeof x.b === 'string' && x.b.length <= BIGGEST;
    if (!Array.isArray(m.list) || m.list.length > MOST || !m.list.every(ok)) return ws.close(4400, 'not understood');
    let n = [], old = [], fresh = [];
    try {
      this.ctx.storage.transactionSync(() => {
        let last = this.last();
        for (const { d, b, was } of m.list) {
          const here = this.sql.exec('SELECT n, d, b FROM rec WHERE d = ?', d).toArray()[0];
          // Another device saved it in the meantime. Nothing is overwritten: this device gets that version and decides again.
          if ((here?.n || 0) !== (was || 0)) { n.push(0); if (here) old.push(here); continue; }
          this.sql.exec('INSERT OR REPLACE INTO rec (n, d, b) VALUES (?, ?, ?)', ++last, d, b); n.push(last); fresh.push({ n: last, d, b });
        }
      });
    } catch { return this.say(ws, { t: 'full', r: m.r }); }
    this.say(ws, { t: 'got', r: m.r, n, old });
    if (fresh.length) for (const x of this.rest(ws)) this.say(x, { t: 'new', list: fresh });
  }
}
