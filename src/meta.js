// What Claude remembers about a board between tool calls and sessions, kept on this machine
// (never in the room, so it costs nothing and needs no schema change on the page):
//
//   keys     node key -> element id, so "add a node after `api`" works next session too
//   links    arrow id -> { from, to }, so arrows can follow boxes people move
//   labels   arrow id -> [label text ids], so a label moves and goes with its arrow
//   parts    element id -> [ids drawn as one thing with it] (entity boxes, sticky notes)
//
// Everything here is a hint. The board itself is the truth: an id that's gone is ignored,
// and graph.js re-reads connections from the shapes, so a user's edits never conflict
// with it. One JSON file per room, named by room id (no key in it).

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIR = process.env.SQUIGLY_STATE_DIR || join(homedir(), '.squigly-mcp', 'rooms');

export class BoardMeta {
  constructor(roomId) {
    this.roomId = roomId;
    this.file = join(DIR, roomId + '.json');
    this.keys = new Map();
    this.links = new Map();
    this.labels = new Map();
    this.parts = new Map();
    /** temporary shapes (highlights) that aren't part of the drawing; not saved */
    this.ephemeral = new Set();
    this.load();
  }

  load() {
    try {
      const j = JSON.parse(readFileSync(this.file, 'utf8'));
      this.keys = new Map(Object.entries(j.keys || {}));
      this.links = new Map(Object.entries(j.links || {}));
      this.labels = new Map(Object.entries(j.labels || {}));
      this.parts = new Map(Object.entries(j.parts || {}));
    } catch {
      /* first time on this board */
    }
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      try {
        mkdirSync(DIR, { recursive: true });
        writeFileSync(
          this.file,
          JSON.stringify({
            keys: Object.fromEntries(this.keys),
            links: Object.fromEntries(this.links),
            labels: Object.fromEntries(this.labels),
            parts: Object.fromEntries(this.parts),
          }),
        );
      } catch {
        /* a hint store; losing it only loses hints */
      }
    }, 200);
  }

  link(arrowId, from, to, labelIds) {
    this.links.set(arrowId, { from, to });
    if (labelIds && labelIds.length) this.labels.set(arrowId, labelIds);
    this.save();
  }

  setKey(key, id) {
    this.keys.set(key, id);
    this.save();
  }

  setParts(id, ids) {
    this.parts.set(id, ids);
    this.save();
  }

  /** Drops what points at ids that are no longer on the board. */
  prune(has) {
    let changed = false;
    for (const [k, id] of this.keys) if (!has(id)) (this.keys.delete(k), (changed = true));
    for (const [a, l] of this.links) {
      if (!has(a)) {
        this.links.delete(a);
        this.labels.delete(a);
        changed = true;
      } else if ((l.from && !has(l.from)) || (l.to && !has(l.to))) {
        this.links.set(a, { from: has(l.from) ? l.from : undefined, to: has(l.to) ? l.to : undefined });
        changed = true;
      }
    }
    for (const [a, ids] of this.labels) {
      const kept = ids.filter(has);
      if (kept.length !== ids.length) {
        if (kept.length) this.labels.set(a, kept);
        else this.labels.delete(a);
        changed = true;
      }
    }
    for (const [id, ids] of this.parts) {
      if (!has(id)) {
        this.parts.delete(id);
        changed = true;
      }
    }
    for (const id of this.ephemeral) if (!has(id)) this.ephemeral.delete(id);
    if (changed) this.save();
  }

  keyOf(id) {
    for (const [k, v] of this.keys) if (v === id) return k;
    return undefined;
  }
}
