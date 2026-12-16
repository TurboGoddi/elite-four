// The server for Elite Four. It keeps the shared copy of your teams, matches, notes, pictures and colors,
// and passes every change on to your other devices.
//
// It can't read any of it. Everything arrives already locked with your sharing code, and the code itself never comes here.
// Devices sign in with a key made from the code. The first one to share takes the server, and from then on only that code gets in,
// until sharing is stopped everywhere.
import { DurableObject } from 'cloudflare:workers';

export default {
  async fetch(request, env) {
    if (request.headers.get('Upgrade') === 'websocket') return env.HOME.getByName('home').fetch(request);
    return new Response('The Elite Four server is running.\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
  }
};

const PAGE = 500000, BIGGEST = 1500000, MOST = 100;
const print = async text => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, '0')).join('');

export class Home extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Every saved record has a number, and a change gives it a new, higher one. "Everything after number 41" is all a device has to ask for.
    this.sql.exec('CREATE TABLE IF NOT EXISTS rec (n INTEGER PRIMARY KEY, d TEXT NOT NULL UNIQUE, b TEXT NOT NULL)');
    this.sql.exec('CREATE TABLE IF NOT EXISTS info (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    // For the owner, if every device and the code are lost: giving RESET a new value in Cloudflare empties the server.
    if (env.RESET && env.RESET !== this.get('reset')) { this.empty(); this.sql.exec("DELETE FROM info"); this.set('reset', env.RESET); }
  }

  get(k) { return this.sql.exec('SELECT v FROM info WHERE k = ?', k).toArray()[0]?.v ?? null; }
  set(k, v) { this.sql.exec('INSERT OR REPLACE INTO info (k, v) VALUES (?, ?)', k, String(v)); }
  empty() { this.sql.exec('DELETE FROM rec'); this.sql.exec("DELETE FROM info WHERE k IN ('owner', 'set')"); }
  last() { return this.sql.exec('SELECT MAX(n) AS n FROM rec').one().n || 0; }
  say(ws, message) { try { ws.send(JSON.stringify(message)); } catch { /* that device just left */ } }
  others(ws) { const id = ws.deserializeAttachment()?.id; return this.ctx.getWebSockets().filter(x => { const a = x.deserializeAttachment(); return a?.in && a.id !== id; }); }

  async fetch() {
    // Anyone who connected and never signed in is shown out when the next one comes.
    for (const ws of this.ctx.getWebSockets()) { const a = ws.deserializeAttachment(); if (!a?.in && Date.now() - (a?.t || 0) > 60000) ws.close(4401, 'not signed in'); }
    const [theirs, ours] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(ours);
    ours.serializeAttachment({ id: crypto.randomUUID(), t: Date.now(), in: false });
    return new Response(null, { status: 101, webSocket: theirs });
  }

  async webSocketMessage(ws, text) {
    let m; try { m = JSON.parse(text); } catch { return ws.close(4400, 'not understood'); }
    if (m?.t === 'in') return this.signIn(ws, m);
    if (!ws.deserializeAttachment()?.in) return ws.close(4401, 'not signed in');
    if (m.t === 'put') return this.save(ws, m);
    if (m.t === 'end') return this.end(ws);
  }
  webSocketClose(ws, code) { try { ws.close(code >= 3000 || code === 1000 ? code : 1000); } catch { /* already closed */ } }
  webSocketError() { }

  async signIn(ws, m) {
    if (typeof m.key !== 'string' || m.key.length < 32 || m.key.length > 200) return ws.close(4400, 'not understood');
    const who = await print(m.key), no = why => { this.say(ws, { t: 'no', why }); ws.close(4403, why); };
    if (this.get('ended ' + who)) return no('ended');
    let owner = this.get('owner');
    if (!owner) { if (!m.make) return no('empty'); owner = who; this.set('owner', who); this.set('set', crypto.randomUUID()); }
    if (owner !== who) return no('taken');
    ws.serializeAttachment({ ...ws.deserializeAttachment(), in: true });
    // Catch up from where this device left off, or from the start if it last saw an older copy.
    const set = this.get('set'), from = m.set === set && m.after > 0 ? m.after : 0;
    this.say(ws, { t: 'in', set }); let list = [], size = 0;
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
    if (fresh.length) for (const x of this.others(ws)) this.say(x, { t: 'new', list: fresh });
  }

  // Sharing was stopped everywhere: the copy goes, every device is told, and the server is free for a new code.
  end(ws) {
    const rest = this.others(ws), owner = this.get('owner');
    this.ctx.storage.transactionSync(() => { this.empty(); this.set('ended ' + owner, Date.now()); });
    for (const x of [ws, ...rest]) { this.say(x, { t: 'ended' }); x.close(1000, 'ended'); }
  }
}
