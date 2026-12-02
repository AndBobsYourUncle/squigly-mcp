// Claude's working session on one room: the room connection plus what makes collaborating
// on a shared board work.
//
// - References: a shape can be named by id, by a node key from an earlier drawing, or by
//   the text written on it, so Claude can build on boxes the user drew.
// - Change tracking: what changed since Claude last looked, and who changed it.
// - Undo: every tool call that changes the board is one step Claude can take back, without
//   undoing anything the user changed since.
// - Following: when someone moves a box, the arrows attached to it follow, so editing
//   Claude's drawing never leaves it broken.

import { BOXY, absPoints, midpoint } from './geom.js';
import { inferGraph } from './graph.js';
import { settledPoints } from './bind.js';
import { connect } from './layout.js';
export { placeEdgeLabel } from './layout.js';
import { BoardMeta } from './meta.js';
import { Room } from './room.js';
import { bounds, boundsOf, makeElement } from './shapes.js';

const clone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));
/** JSON with sorted keys, so the same shape compares equal however its fields were ordered. */
const stable = (v) =>
  JSON.stringify(v ?? null, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const same = (a, b) => stable(a) === stable(b);
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

export const SPEEDS = { instant: 0, fast: 120, normal: 300, slow: 600 };

export class Board {
  /** @param {Room} room */
  constructor(room, log = () => {}) {
    this.room = room;
    this.log = log;
    this.meta = new BoardMeta(room.roomId);
    this.history = [];
    this.lastLook = null;
    this.followTimers = new Map();
    this.speed = 'normal';
    room.onOtherEdit = (id, vid, before, after) => this.onOtherEdit(id, vid, before, after);
    this.learnLinks();
  }

  get elements() {
    return this.room.elements;
  }

  has(id) {
    return this.room.elements.has(id);
  }

  get(id) {
    return this.room.elements.get(id);
  }

  /** Everything except Claude's temporary highlights. */
  drawing() {
    return this.room.list().filter((e) => !this.meta.ephemeral.has(e.id));
  }

  graph() {
    this.meta.prune((id) => this.has(id));
    const g = inferGraph(this.drawing(), { links: this.meta.links, ignore: this.meta.ephemeral });
    this.learnLinks(g);
    return g;
  }

  /**
   * Remembers which arrows join which boxes, read from the drawing itself, so arrows follow
   * their boxes even on a board Claude didn't draw, or drew in another session or on another
   * machine. Only firmly attached ends count, and what's already known isn't overwritten.
   */
  learnLinks(g = null) {
    g = g || inferGraph(this.drawing(), { links: this.meta.links, ignore: this.meta.ephemeral });
    let added = 0;
    for (const e of g.edges) {
      if (e.loose || !e.from || !e.to || e.from === e.to || (this.meta.links.has(e.id) && !e.bound)) continue;
      this.meta.links.set(e.id, { from: e.from, to: e.to });
      if (e.label_ids && e.label_ids.length) this.meta.labels.set(e.id, e.label_ids);
      added++;
    }
    if (added) this.meta.save();
    return added;
  }

  // ---------------------------------------------------------------- references

  /**
   * An element id from a reference: an id, a node key Claude used before, or the text on a
   * box (exact, then unique partial match, ignoring case).
   */
  resolve(ref, g = null) {
    if (ref == null || ref === '') throw new Error('Empty shape reference');
    const s = String(ref);
    if (this.has(s)) return s;
    const keyed = this.meta.keys.get(s);
    if (keyed && this.has(keyed)) return keyed;
    g = g || this.graph();
    const want = norm(s);
    const plain = g.nodes.filter((n) => n.label);
    let hits = plain.filter((n) => norm(n.label) === want);
    if (!hits.length) hits = plain.filter((n) => norm(n.label).split(/\n| \/ /)[0] === want);
    if (!hits.length) hits = plain.filter((n) => norm(n.label).includes(want));
    if (hits.length === 1) return hits[0].id;
    // Free text and sketches can be referred to by id only; a note's text works too.
    const notes = g.notes.filter((t) => norm(t.text) === want || norm(t.text).includes(want));
    if (!hits.length && notes.length === 1) return notes[0].id;
    if (hits.length > 1) {
      // Prefer a box over a frame of the same name.
      const boxes = hits.filter((n) => !n.frame);
      if (boxes.length === 1) return boxes[0].id;
      throw new Error(`"${s}" matches ${hits.length} shapes: ${hits.map((n) => `[${n.id}] "${n.label.split('\n')[0]}"`).join(', ')}. Use an id.`);
    }
    const known = plain.slice(0, 25).map((n) => `"${n.label.split('\n')[0]}"`);
    throw new Error(`Nothing on the board is called "${s}".` + (known.length ? ` Boxes: ${known.join(', ')}` : ' The board has no labelled boxes.'));
  }

  // ---------------------------------------------------------------- writing, paced, with undo

  begin(name) {
    return { name, before: new Map(), after: new Map() };
  }

  /**
   * Puts (or deletes, when an entry is { del: id }) shapes one at a time at the given pace.
   * keepView leaves what followers see alone (the caller frames it itself).
   */
  async apply(tx, items, speed, { keepView = false } = {}) {
    const pace = SPEEDS[speed ?? this.speed] ?? SPEEDS.normal;
    const waits = [];
    if (pace) {
      this.room.drawing = true;
      // Frame what's being drawn (with what it touches nearby) for anyone following, unless
      // it's already in their view (so a view Claude chose with move_cursor stays).
      const all = boundsOf(items.filter((it) => !it.del));
      const v = this.room.viewport;
      const inView = all && v && all.x >= v.x && all.y >= v.y && all.x + all.w <= v.x + v.w && all.y + all.h <= v.y + v.h;
      if (all && !keepView && !inView) {
        const w = Math.max(900, all.w + 240);
        const h = Math.max(560, all.h + 200);
        this.room.viewport = { x: all.x + all.w / 2 - w / 2, y: all.y + all.h / 2 - h / 2, w, h };
      }
    }
    try {
      await this.applyItems(tx, items, pace, waits);
    } finally {
      if (pace) this.room.drawing = false;
    }
    const results = await Promise.all(waits);
    return results.filter((x) => !x).length;
  }

  async applyItems(tx, items, pace, waits) {
    for (const it of items) {
      if (it.del) {
        if (!this.has(it.del)) continue;
        if (!tx.before.has(it.del)) tx.before.set(it.del, clone(this.get(it.del)));
        if (pace) await this.room.glideTo(...anchor(this.get(it.del)), pace * 0.5);
        waits.push(this.room.del(it.del));
        if (pace) await sleep(pace * 0.2);
        continue;
      }
      const e = it;
      if (!tx.before.has(e.id)) tx.before.set(e.id, clone(this.get(e.id) || null));
      if (pace) await this.room.glideTo(...anchor(e), pace * 0.7);
      waits.push((await this.room.stage(e)).done);
      if (pace) await sleep(pace * 0.3);
    }
  }

  /** Records the step for undo, and counts it as seen (it's Claude's own change). */
  commit(tx) {
    for (const id of tx.before.keys()) {
      const now = clone(this.get(id) || null);
      tx.after.set(id, now);
      if (this.lastLook) {
        if (now && !this.meta.ephemeral.has(id)) this.lastLook.set(id, stable(now));
        else this.lastLook.delete(id);
      }
    }
    const real = Array.from(tx.before.keys()).some((id) => !this.meta.ephemeral.has(id));
    if (real) {
      this.history.push(tx);
      if (this.history.length > 50) this.history.shift();
    }
  }

  /** Takes back Claude's last change(s), leaving alone anything someone has edited since. */
  async undo(steps = 1, speed) {
    const report = { undone: [], kept: [] };
    for (let i = 0; i < steps && this.history.length; i++) {
      const tx = this.history.pop();
      const back = this.begin('undo ' + tx.name);
      const items = [];
      for (const [id, before] of tx.before) {
        const after = tx.after.get(id);
        const now = this.get(id) || null;
        if (!same(now, after)) {
          report.kept.push(id);
          continue;
        }
        if (before) items.push(clone(before));
        else if (now) items.push({ del: id });
      }
      await this.apply(back, items, speed);
      // An undo isn't itself undoable here, but it is seen.
      for (const id of back.before.keys()) if (this.lastLook) this.get(id) ? this.lastLook.set(id, stable(this.get(id))) : this.lastLook.delete(id);
      report.undone.push(tx.name);
    }
    return report;
  }

  // ---------------------------------------------------------------- what changed

  snapshotMap() {
    return new Map(this.drawing().map((e) => [e.id, stable(e)]));
  }

  /**
   * What other people changed since Claude last looked (null on the first look). Each
   * change says who made it, by the name on their cursor.
   */
  changesSinceLook() {
    if (!this.lastLook) return null;
    const cur = this.snapshotMap();
    const me = this.room.viewerId;
    const out = [];
    const who = (id) => {
      const ed = this.room.lastEditor.get(id);
      if (ed && ed.vid === me) return null;
      return this.room.nameOf(ed && ed.vid);
    };
    for (const [id, json] of cur) {
      const was = this.lastLook.get(id);
      if (was === json) continue;
      const by = who(id);
      if (by === null) continue;
      const e = JSON.parse(json);
      if (!was) out.push({ change: 'added', id, by, what: describeBrief(e) });
      else out.push({ change: kindOfChange(JSON.parse(was), e), id, by, what: describeBrief(e) });
    }
    for (const [id, was] of this.lastLook) {
      if (cur.has(id)) continue;
      const by = who(id);
      if (by === null) continue;
      out.push({ change: 'deleted', id, by, what: describeBrief(JSON.parse(was)) });
    }
    return out;
  }

  markLooked() {
    this.lastLook = this.snapshotMap();
  }

  // ---------------------------------------------------------------- arrows follow boxes

  onOtherEdit(id, vid, before, after) {
    if (!after) return;
    if (BOXY.has(after.type) && before && !same(bounds(before), bounds(after))) {
      clearTimeout(this.followTimers.get(id));
      // Wait for the drag to settle: the page sends the final position once it's dropped.
      this.followTimers.set(
        id,
        setTimeout(() => {
          this.followTimers.delete(id);
          this.follow(id).catch((e) => this.log('follow: ' + e.message));
        }, 150),
      );
    } else if (after.type === 'arrow' || after.type === 'line') {
      // Someone drew an arrow, or moved its ends: read what it's attached to now (by shape
      // alone: their gesture says where it goes, not what was remembered).
      const g = inferGraph(this.drawing(), { ignore: this.meta.ephemeral });
      const e = g.edges.find((x) => x.id === id);
      if (e) {
        this.meta.link(id, e.from || undefined, e.to || undefined);
        if (e.label_ids && e.label_ids.length) this.meta.labels.set(id, e.label_ids);
      }
    } else if (after.type === 'text' && !before) {
      // A label someone writes next to an arrow travels with it from now on.
      const g = inferGraph(this.drawing(), { links: this.meta.links, ignore: this.meta.ephemeral });
      for (const e of g.edges) if (e.label_ids && e.label_ids.includes(id) && this.meta.links.has(e.id)) this.meta.labels.set(e.id, e.label_ids);
    }
  }

  /**
   * Re-routes every arrow attached to box `id`, and moves their labels with them. Arrows
   * someone else just changed are left alone: a Squigly page with arrow binding (v25 on)
   * moves them itself, live, as the box is dragged, so this only covers older pages.
   */
  async follow(id, tx = null) {
    const me = this.room.viewerId;
    const handled = (aid) => {
      const ed = this.room.lastEditor.get(aid);
      return !!ed && ed.vid !== me && Date.now() - ed.at < 5000;
    };
    const items = this.rerouteItems([id], new Map(), handled);
    if (!items.length) return;
    // Following is a reaction, not something to undo or report as Claude's work.
    const t = tx || this.begin('follow');
    await this.apply(t, items, 'instant');
    if (!tx && this.lastLook) for (const e of items) if (e.id && this.lastLook.has(e.id)) this.lastLook.set(e.id, stable(this.get(e.id)));
  }

  /** The arrows (and their labels) attached to these boxes, re-routed to where they are now. */
  rerouteItems(boxIds, overrides = new Map(), skip = () => false) {
    const set = new Set(boxIds);
    const cur = (id) => overrides.get(id) || this.get(id);
    const items = [];
    for (const [aid, l] of this.meta.links) {
      if (!(set.has(l.from) || set.has(l.to)) || skip(aid)) continue;
      const arrow = this.get(aid);
      if (!arrow) continue;
      const old = absPoints(arrow);
      const A = l.from && cur(l.from);
      const B = l.to && cur(l.to);
      if (!A && !B) continue;
      let pts = (arrow.sb || arrow.eb) && settledPoints(arrow, (id) => (set.has(id) || overrides.has(id) ? cur(id) : this.get(id)));
      if (pts) pts = pts.map((p) => [round2(p[0]), round2(p[1])]);
      else if (A && B) pts = connect(boxOf(A), boxOf(B));
      else if (A) pts = [connect(boxOf(A), { x: old[old.length - 1][0], y: old[old.length - 1][1] })[0], old[old.length - 1]];
      else pts = [old[0], connect({ x: old[0][0], y: old[0][1] }, boxOf(B))[1]];
      if (A && B && A.id === B.id) continue; // a loop; leave it
      const next = makeElement({ ...arrow, points: pts }, arrow.z);
      items.push(next);
      for (const lid of this.meta.labels.get(aid) || []) {
        const t = this.get(lid);
        if (!t) continue;
        const m0 = midpoint(old);
        const m1 = midpoint(pts);
        items.push({ ...t, x: round2(t.x + (m1.x - m0.x)), y: round2(t.y + (m1.y - m0.y)) });
      }
    }
    return items;
  }
}

function boxOf(e) {
  const b = bounds(e);
  return { ...e, x: b.x, y: b.y, w: b.w, h: b.h };
}

function anchor(e) {
  const a = Room.anchorOf(e);
  return [a.x, a.y];
}

const round2 = (n) => Math.round(n * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function describeBrief(e) {
  const t = e.label || e.text;
  const name = t ? `"${String(t).split('\n')[0].slice(0, 60)}"` : '';
  const b = bounds(e);
  return `${e.type}${name ? ' ' + name : ''} at (${Math.round(b.x)},${Math.round(b.y)})`;
}

function kindOfChange(a, b) {
  const kinds = [];
  if ((a.label || a.text || '') !== (b.label || b.text || '')) kinds.push('text changed');
  const ba = bounds(a);
  const bb = bounds(b);
  if (Math.round(ba.x) !== Math.round(bb.x) || Math.round(ba.y) !== Math.round(bb.y)) kinds.push('moved');
  if (Math.round(ba.w) !== Math.round(bb.w) || Math.round(ba.h) !== Math.round(bb.h)) kinds.push('resized');
  if (a.stroke !== b.stroke || a.fill !== b.fill || a.fillStyle !== b.fillStyle || a.ss !== b.ss || a.sw !== b.sw) kinds.push('restyled');
  if (a.type !== b.type) kinds.push('changed shape');
  return kinds.join(', ') || 'changed';
}

export { boundsOf };
