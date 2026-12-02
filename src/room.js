// One live Squigly room, joined the way the page joins it: a WebSocket to Squigly's live
// relay, the same frames as the page's runtime, and every write
// encrypted here with the room key from the link. The key never leaves this process.
//
// Frames in: hello (room snapshot, our viewer id, send rates), room (a new snapshot), relay
// (other people's messages, [viewerId, msg]), presence, rate, rejected, gap. Out:
// '<channel>\n<json>'. The edge's handler files each put under e_<id> in room state, but it
// can miss a tick (it does while it warms up), so like the page every write is confirmed
// against the next snapshots and resent until it lands.

import { aadFor, importKey, newRawKey, randId, seal, unseal, ROOM_ID_RE, ROOM_KEY_RE } from './crypto.js';

export const DEFAULT_HOST = 'someone.tessryx.app';
export const DEFAULT_ENDPOINT = 'scribble/live';
export const LINK_BASE = 'https://squigly.app/';

const MAX_MSG_BYTES = 1024; // the edge's limit per message, channel name included
const BYE_X = -10000000; // the page's "I've left" cursor
const CONFIRM_MS = 1500;
const MAX_TRIES = 8;

function sameChunks(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export class Room {
  /**
   * @param {{ roomId?: string, rawKey?: string, host?: string, endpoint?: string, name?: string, color?: number, log?: (m: string) => void }} opts
   */
  constructor(opts = {}) {
    this.roomId = opts.roomId || randId(20);
    this.rawKey = opts.rawKey || newRawKey();
    if (!ROOM_ID_RE.test(this.roomId)) throw new Error('Room id must be 12-32 lowercase letters or digits');
    if (!ROOM_KEY_RE.test(this.rawKey)) throw new Error('Room key must be 22 base64url characters');
    this.host = opts.host || DEFAULT_HOST;
    this.endpoint = opts.endpoint || DEFAULT_ENDPOINT;
    this.name = (opts.name || 'Claude').slice(0, 24);
    this.color = Number.isInteger(opts.color) ? opts.color : 3;
    this.log = opts.log || (() => {});

    this.key = null;
    this.ws = null;
    this.viewerId = '';
    this.connected = false;
    this.closed = false;
    this.resume = '';
    this.seen = null;
    this.sendHz = { ops: 25, cur: 20 };
    this.attempts = 0;

    /** Latest room snapshot as the edge holds it: { e_<id>: chunks, tc: chunks } */
    this.shared = {};
    /** id -> plain element (decrypted), kept current from snapshots and relays */
    this.elements = new Map();
    this.title = null;
    /** ciphertext cache: chunks.join('') -> plain, so a snapshot only decrypts what changed */
    this.plainCache = new Map();
    this.peers = new Map(); // viewerId -> { name, x, y, at }
    this.presence = null;

    /** id -> { msg, tries, sentAt, resolve } writes waiting for the snapshot to show them */
    this.pending = new Map();
    this.queue = []; // ops waiting for their turn under the send rate
    this.pumpTimer = null;
    this.lastOpAt = 0;
    this.lastCurAt = 0;
    this.curTimer = null;
    this.curWaiting = null;
    this.retryTimer = null;
    this.readyWaiters = [];
    this.lastSnapshotAt = 0;

    /** id -> { vid, at }: who last changed each shape (ours too, as this.viewerId) */
    this.lastEditor = new Map();
    /** vid -> last name seen on their cursor */
    this.names = new Map();
    /** when someone else last changed a shape (ms), for waiting until they pause */
    this.lastOtherEditAt = 0;
    /** called with (id, vid, before, after) whenever someone else changes a shape */
    this.onOtherEdit = null;
  }

  noteEdit(id, vid, before, after) {
    // A relay naming who made a change the snapshot already brought: keep the name.
    const prev = this.lastEditor.get(id);
    if (vid === undefined && prev && prev.vid && prev.vid !== this.viewerId && Date.now() - prev.at < 3000) vid = prev.vid;
    this.lastEditor.set(id, { vid, at: Date.now() });
    if (vid !== this.viewerId) {
      this.lastOtherEditAt = Date.now();
      if (this.onOtherEdit) {
        try {
          this.onOtherEdit(id, vid, before, after);
        } catch (e) {
          this.log('onOtherEdit: ' + e.message);
        }
      }
    }
  }

  nameOf(vid) {
    if (!vid) return 'someone';
    if (vid === this.viewerId) return this.name;
    return this.names.get(vid) || this.peers.get(vid)?.name || 'someone';
  }

  get link() {
    return LINK_BASE + '#room=' + this.roomId + ',' + this.rawKey;
  }

  aad(kind, id) {
    return aadFor(this.roomId, kind, id);
  }

  async open(timeoutMs = 15000) {
    this.key = await importKey(this.rawKey);
    this.connect();
    this.retryTimer = setInterval(() => this.retryUnconfirmed(), 500);
    await this.ready(timeoutMs);
  }

  ready(timeoutMs = 15000) {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timed out joining the room')), timeoutMs);
      this.readyWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  url() {
    const q = new URLSearchParams({ room: this.roomId });
    if (this.resume) q.set('_resume', this.resume);
    if (this.resume && this.seen !== null) q.set('_since', String(this.seen));
    return 'wss://' + this.host + '/_live/' + this.endpoint + '?' + q.toString();
  }

  connect() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url());
    } catch (e) {
      this.log('connect failed: ' + e.message);
      this.backoff();
      return;
    }
    this.ws = ws;
    let pinger = null;
    ws.onopen = () => {
      pinger = setInterval(() => {
        try {
          ws.send('ping');
        } catch {
          /* closing */
        }
      }, 30000);
    };
    ws.onmessage = (m) => {
      if (m.data === 'pong') return;
      let f;
      try {
        f = JSON.parse(m.data);
      } catch {
        return;
      }
      this.onFrame(f).catch((e) => this.log('frame error: ' + e.message));
    };
    ws.onclose = (e) => {
      clearInterval(pinger);
      this.connected = false;
      if (this.closed) return;
      this.log('socket closed ' + e.code + ' ' + (e.reason || ''));
      if (e.code === 4000) return this.later(100);
      if (e.code === 4403 || e.code === 4404 || e.code === 4410) {
        this.closed = true;
        this.closeReason = e.reason || 'The room closed';
        return;
      }
      if (e.code === 4402) return this.later(60000);
      if (e.code === 4429) return this.later(3000 + Math.random() * 2000);
      this.backoff();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  later(ms) {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), ms);
  }

  backoff() {
    this.attempts++;
    this.later(Math.min(30000, 1000 * 2 ** (this.attempts - 1)) + Math.random() * 250);
  }

  async onFrame(f) {
    switch (f.t) {
      case 'hello':
        this.attempts = 0;
        this.resume = f.resume || '';
        if (this.seen === null && typeof f.n === 'number') this.seen = f.n;
        this.viewerId = f.vid || '';
        if (f.send_hz) Object.assign(this.sendHz, f.send_hz);
        if (f.presence) this.presence = f.presence;
        if (f.room) await this.applySnapshot(f.room.shared || {});
        this.connected = true;
        this.readyWaiters.splice(0).forEach((w) => w());
        this.pump();
        this.announce();
        break;
      case 'rate':
        if (f.send_hz) Object.assign(this.sendHz, f.send_hz);
        break;
      case 'room':
        if (typeof f.n === 'number') this.seen = f.n;
        await this.applySnapshot(f.shared || {});
        break;
      case 'relay':
        if (f.z > 0) this.sendHz[f.c] = f.z;
        await this.applyRelay(f.c, f.m || []);
        break;
      case 'presence':
        this.presence = f;
        for (const l of f.left || []) this.peers.delete(l.vid || l);
        if ((f.joined || []).length) this.announce();
        break;
      case 'rejected':
        this.log('edge rejected a message on ' + f.c + ': ' + f.reason + (f.detail ? ' (' + f.detail + ')' : ''));
        break;
      case 'gap':
        this.resume = '';
        this.seen = null;
        try {
          this.ws.close(4000, 'gap');
        } catch {
          /* ignore */
        }
        break;
      default:
        break;
    }
  }

  async open1(chunks, aad) {
    const k = aad + '|' + chunks.join('');
    if (this.plainCache.has(k)) return this.plainCache.get(k);
    let v = null;
    try {
      v = await unseal(this.key, chunks, aad);
    } catch {
      v = null; // wrong key or tampered: the page skips these too
    }
    if (this.plainCache.size > 5000) this.plainCache.clear();
    this.plainCache.set(k, v);
    return v;
  }

  async applySnapshot(shared) {
    this.shared = shared;
    this.lastSnapshotAt = Date.now();
    const next = new Map();
    for (const k of Object.keys(shared)) {
      if (!k.startsWith('e_') || !Array.isArray(shared[k])) continue;
      const id = k.slice(2);
      const e = await this.open1(shared[k], this.aad('e', id));
      if (e && typeof e === 'object') next.set(id, { ...e, id });
    }
    // A write of ours still in flight wins over a snapshot that hasn't caught up.
    for (const [id, p] of this.pending) {
      if (p.msg.op === 'put' && p.plain) next.set(id, { ...p.plain, id });
      if (p.msg.op === 'del') next.delete(id);
    }
    // The snapshot can bring someone's change before their relay message does (or instead of
    // it, after a reconnect), so changes are noticed here too. The relay, when it comes,
    // names who made it. Not on the first snapshot: that's just what was already there.
    const changed = [];
    if (this.connected) {
      for (const [id, e] of next) {
        const was = this.elements.get(id);
        if (!this.pending.has(id) && JSON.stringify(was) !== JSON.stringify(e)) changed.push([id, was || null, e]);
      }
      for (const [id, was] of this.elements) if (!next.has(id) && !this.pending.has(id)) changed.push([id, was, null]);
    }
    this.elements = next;
    for (const [id, was, now] of changed) {
      const ed = this.lastEditor.get(id);
      // Our own confirmed write coming back looks like a change only if it differs; skip ours.
      if (ed && ed.vid === this.viewerId && Date.now() - ed.at < 5000) continue;
      this.noteEdit(id, undefined, was, now);
    }
    if (Array.isArray(shared.tc)) {
      const t = await this.open1(shared.tc, this.aad('t', 'title'));
      if (t && typeof t.t === 'string') this.title = t.t;
    }
    this.confirm();
  }

  async applyRelay(channel, entries) {
    for (const [vid, msg] of entries) {
      if (vid === this.viewerId || !msg) continue;
      if (channel === 'cur') {
        const c = await this.open1(msg.c, this.aad('c', 'cur'));
        if (!c || typeof c.x !== 'number') continue;
        if (c.x <= BYE_X) this.peers.delete(vid);
        else {
          this.peers.set(vid, { name: c.n || 'Guest', x: c.x, y: c.y, at: Date.now(), view: Array.isArray(c.v) && c.v.length === 4 ? c.v : null });
          if (c.n) this.names.set(vid, c.n);
        }
        continue;
      }
      if (channel !== 'ops' || typeof msg.id !== 'string') continue;
      if (msg.op === 'del') {
        const before = this.elements.get(msg.id) || null;
        this.elements.delete(msg.id);
        this.noteEdit(msg.id, vid, before, null);
      } else if (msg.op === 'put') {
        const e = await this.open1(msg.c, this.aad('e', msg.id));
        if (e && typeof e === 'object') {
          const before = this.elements.get(msg.id) || null;
          const after = { ...e, id: msg.id };
          this.elements.set(msg.id, after);
          this.noteEdit(msg.id, vid, before, after);
        }
      } else if (msg.op === 'title') {
        const t = await this.open1(msg.c, this.aad('t', 'title'));
        if (t && typeof t.t === 'string') this.title = t.t;
      }
    }
  }

  // ---------------------------------------------------------------- writes

  /** Encrypts one element and queues it. Resolves once the room snapshot holds it. */
  async put(el) {
    const { done } = await this.stage(el);
    return done;
  }

  /**
   * Encrypts and queues one element, returning (wrapped, so awaiting this doesn't wait for
   * it) the promise that resolves when the room holds it. Staging shapes one after another
   * keeps them in drawing order.
   */
  async stage(el) {
    const { id, ...rest } = el;
    if (!/^[a-z0-9_]{1,24}$/.test(id || '')) throw new Error('Bad element id ' + id);
    const c = await seal(this.key, rest, this.aad('e', id));
    const msg = { op: 'put', id, c };
    this.checkSize(msg, id);
    this.elements.set(id, { ...rest, id });
    this.lastEditor.set(id, { vid: this.viewerId, at: Date.now() });
    return { done: this.enqueue(id, msg, rest) };
  }

  del(id) {
    this.elements.delete(id);
    this.lastEditor.set(id, { vid: this.viewerId, at: Date.now() });
    return this.enqueue(id, { op: 'del', id }, null);
  }

  async setTitle(title) {
    const t = Array.from(String(title || 'Untitled')).slice(0, 120).join('');
    const c = await seal(this.key, { t }, this.aad('t', 'title'));
    this.title = t;
    return this.enqueue('__title', { op: 'title', id: 'title', c }, null);
  }

  checkSize(msg, id) {
    const bytes = Buffer.byteLength('ops\n' + JSON.stringify(msg));
    if (bytes > MAX_MSG_BYTES || msg.c.length > 16) {
      throw new Error(`Shape ${id} is too big to send (${bytes} bytes encrypted, the limit is ${MAX_MSG_BYTES}). Shorten its text or use fewer points.`);
    }
  }

  enqueue(key, msg, plain) {
    const old = this.pending.get(key);
    if (old) old.resolve(false); // superseded by a newer write of the same shape
    return new Promise((resolve) => {
      this.pending.set(key, { msg, plain, tries: 0, sentAt: 0, resolve });
      this.queue = this.queue.filter((q) => q !== key);
      this.queue.push(key);
      this.pump();
    });
  }

  pump() {
    if (this.pumpTimer || !this.connected) return;
    const step = () => {
      this.pumpTimer = null;
      if (!this.connected || !this.queue.length) return;
      const hz = Math.min(this.sendHz.ops || 25, 25);
      const gap = 1000 / hz;
      const wait = this.lastOpAt + gap - Date.now();
      if (wait > 0) {
        this.pumpTimer = setTimeout(step, wait);
        return;
      }
      const key = this.queue.shift();
      const p = this.pending.get(key);
      if (p) {
        this.sendRaw('ops', p.msg);
        p.tries++;
        p.sentAt = Date.now();
        this.lastOpAt = p.sentAt;
      }
      if (this.queue.length) this.pumpTimer = setTimeout(step, gap);
    };
    step();
  }

  sendRaw(channel, data) {
    try {
      this.ws.send(channel + '\n' + JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  confirm() {
    for (const [key, p] of this.pending) {
      let ok = false;
      if (p.msg.op === 'put') ok = sameChunks(this.shared['e_' + p.msg.id], p.msg.c);
      else if (p.msg.op === 'del') ok = !('e_' + p.msg.id in this.shared);
      else if (p.msg.op === 'title') ok = sameChunks(this.shared.tc, p.msg.c);
      if (ok && p.sentAt) {
        this.pending.delete(key);
        p.resolve(true);
      }
    }
  }

  retryUnconfirmed() {
    if (!this.connected) return;
    const now = Date.now();
    for (const [key, p] of this.pending) {
      if (!p.sentAt || now - p.sentAt < CONFIRM_MS || this.queue.includes(key)) continue;
      if (p.tries >= MAX_TRIES) {
        this.pending.delete(key);
        p.resolve(false);
        continue;
      }
      this.queue.push(key);
    }
    this.pump();
  }

  /** Waits until everything queued has been sent (not necessarily confirmed). */
  async drained(timeoutMs = 10000) {
    const end = Date.now() + timeoutMs;
    while ((this.queue.length || this.pumpTimer) && Date.now() < end) await new Promise((r) => setTimeout(r, 15));
  }

  /** Waits for every queued write to land (or give up). Returns how many didn't. */
  async flush(timeoutMs = 20000) {
    const end = Date.now() + timeoutMs;
    while (this.pending.size && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    return this.pending.size;
  }

  // ---------------------------------------------------------------- cursor

  /** Where a shape "is" for the cursor: a box's middle, a line's last point. */
  static anchorOf(el) {
    let x = el.x || 0;
    let y = el.y || 0;
    if (Array.isArray(el.points) && el.points.length) {
      const last = el.points[el.points.length - 1];
      x += last[0];
      y += last[1];
    } else {
      x += (el.w || 0) / 2;
      y += (el.h || 0) / 2;
    }
    return { x, y };
  }

  /**
   * Glides Claude's cursor to (x, y) over `ms`, eased, so people can see where the next
   * shape is going before it lands. The page smooths cursors between updates too, so a
   * step every ~50 ms looks continuous.
   */
  async glideTo(x, y, ms) {
    const from = this.cursorAt || { x, y };
    if (!(ms > 0) || !this.cursorAt) {
      this.cursorAt = { x, y };
      this.sendCursor(x, y);
      return;
    }
    const steps = Math.max(1, Math.round(ms / 50));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2; // ease in-out
      this.cursorAt = { x: from.x + (x - from.x) * e, y: from.y + (y - from.y) * e };
      this.sendCursor(this.cursorAt.x, this.cursorAt.y);
      await new Promise((r) => setTimeout(r, ms / steps));
    }
  }

  /**
   * Sends the cursor where it is (or parks it beside the drawing), so pages show Claude's
   * name straight away instead of "Joining…" until it first moves. Pages that join later
   * only learn a name from a cursor message, so this runs again whenever someone joins.
   */
  announce() {
    if (!this.connected || !this.key) return;
    if (!this.cursorAt) {
      let x = 0, y = 0, any = false;
      for (const e of this.elements.values()) {
        const ex = Number(e.x) || 0, ey = Number(e.y) || 0;
        if (!any || ex < x) x = ex;
        if (!any || ey < y) y = ey;
        any = true;
      }
      this.cursorAt = any ? { x: x - 40, y: y - 40 } : { x: 0, y: 0 };
    }
    this.sendCursor(this.cursorAt.x, this.cursorAt.y);
  }

  sendCursor(x, y) {
    this.curWaiting = { x: Math.round(x), y: Math.round(y) };
    if (this.curTimer) return;
    const go = async () => {
      this.curTimer = null;
      const p = this.curWaiting;
      if (!p || !this.connected) return;
      this.curWaiting = null;
      this.lastCurAt = Date.now();
      // a: 1 while drawing, so the page can say "Claude is drawing" and offer to follow.
      // v is the view someone following Claude gets: the whole drawing in progress when there
      // is one, so they watch it build in one frame instead of chasing the cursor.
      const vp = this.viewport || { x: p.x - 600, y: p.y - 400, w: 1200, h: 800 };
      const msg = { x: p.x, y: p.y, n: this.name, c: this.color, v: [Math.round(vp.x), Math.round(vp.y), Math.round(vp.w), Math.round(vp.h)], a: this.drawing ? 1 : 0 };
      const c = await seal(this.key, msg, this.aad('c', 'cur'));
      this.sendRaw('cur', { c });
    };
    const wait = this.lastCurAt + 60 - Date.now();
    this.curTimer = setTimeout(go, Math.max(0, wait));
  }

  async sendBye() {
    if (!this.connected || !this.key) return;
    const c = await seal(this.key, { x: BYE_X, y: BYE_X, n: '', c: 0 }, this.aad('c', 'cur'));
    this.sendRaw('cur', { c });
  }

  // ---------------------------------------------------------------- reads

  list() {
    return Array.from(this.elements.values()).sort((a, b) => (a.z || 0) - (b.z || 0) || (a.id < b.id ? -1 : 1));
  }

  nextZ() {
    let z = 0;
    for (const e of this.elements.values()) z = Math.max(z, Number(e.z) || 0);
    return z + 1;
  }

  people() {
    const list = this.presence && Array.isArray(this.presence.list) ? this.presence.list : null;
    const named = Array.from(this.peers.entries()).map(([vid, p]) => ({ vid, name: p.name, x: p.x, y: p.y }));
    return { count: this.presence ? this.presence.count : undefined, here: list ? list.map((x) => x.vid) : null, cursors: named, me: this.viewerId };
  }

  async close() {
    if (this.closed) return;
    try {
      await this.flush(5000);
      await this.sendBye();
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      /* ignore */
    }
    this.closed = true;
    clearInterval(this.retryTimer);
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.pumpTimer);
    clearTimeout(this.curTimer);
    for (const p of this.pending.values()) p.resolve(false);
    this.pending.clear();
    try {
      this.ws && this.ws.close(1000);
    } catch {
      /* ignore */
    }
  }
}
