// The collaborative layer without the network: a fake room stands in for the live one.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const stateDir = mkdtempSync(join(tmpdir(), 'squigly-test-'));
process.env.SQUIGLY_STATE_DIR = stateDir;
process.on('exit', () => rmSync(stateDir, { recursive: true, force: true }));

const { Board } = await import('../src/board.js');
const { editDiagram } = await import('../src/edit.js');
const { inferGraph, summarize } = await import('../src/graph.js');
const { layoutDiagram } = await import('../src/layout.js');
const { parseMermaid } = await import('../src/mermaid.js');
const { layoutSequence, parseSequence } = await import('../src/sequence.js');
const { layoutMindmap, parseMindmap } = await import('../src/mindmap.js');
const { parseClass, parseEr } = await import('../src/entity.js');
const { toMermaid } = await import('../src/export.js');
const { toPng, toSvg } = await import('../src/render.js');
const { makeElement, bounds } = await import('../src/shapes.js');
const { absPoints, overlaps } = await import('../src/geom.js');

let roomN = 0;
class FakeRoom {
  constructor() {
    this.roomId = 'testroom' + String(++roomN).padStart(6, '0');
    this.elements = new Map();
    this.viewerId = 'a_claude';
    this.name = 'Claude';
    this.lastEditor = new Map();
    this.lastOtherEditAt = 0;
    this.onOtherEdit = null;
    this.names = new Map([['a_user', 'Nick']]);
  }
  list() {
    return Array.from(this.elements.values()).sort((a, b) => (a.z || 0) - (b.z || 0));
  }
  nextZ() {
    return Math.max(0, ...Array.from(this.elements.values()).map((e) => e.z || 0)) + 1;
  }
  async stage(el) {
    const { id, ...rest } = el;
    this.elements.set(id, { ...rest, id });
    this.lastEditor.set(id, { vid: this.viewerId });
    return { done: Promise.resolve(true) };
  }
  del(id) {
    this.elements.delete(id);
    this.lastEditor.set(id, { vid: this.viewerId });
    return Promise.resolve(true);
  }
  async glideTo() {}
  async drained() {}
  nameOf(vid) {
    return vid === this.viewerId ? this.name : this.names.get(vid) || 'someone';
  }
  people() {
    return { cursors: [] };
  }
  /** The user changes a shape, as a relay from their browser would. */
  userPut(el) {
    const before = this.elements.get(el.id) || null;
    this.elements.set(el.id, el);
    this.lastEditor.set(el.id, { vid: 'a_user' });
    this.lastOtherEditAt = Date.now();
    this.onOtherEdit && this.onOtherEdit(el.id, 'a_user', before, el);
  }
  userDel(id) {
    const before = this.elements.get(id);
    this.elements.delete(id);
    this.lastEditor.set(id, { vid: 'a_user' });
    this.onOtherEdit && this.onOtherEdit(id, 'a_user', before, null);
  }
}

async function boardWith(spec) {
  const room = new FakeRoom();
  const b = new Board(room);
  b.speed = 'instant';
  if (spec) {
    const laid = layoutDiagram(spec, { x: 0, y: 0 }, 1);
    const tx = b.begin('draw');
    await b.apply(tx, laid.elements, 'instant');
    for (const [k, id] of Object.entries(laid.nodes)) b.meta.setKey(k, id);
    for (const l of laid.edges) b.meta.link(l.id, l.from_id, l.to_id, l.label_id ? [l.label_id] : []);
    b.commit(tx);
    b.markLooked();
    return { b, room, laid };
  }
  b.markLooked();
  return { b, room };
}

const ABC = {
  direction: 'TB',
  nodes: [{ id: 'a', label: 'Browser' }, { id: 'b', label: 'API' }, { id: 'c', label: 'Database' }],
  edges: [{ from: 'a', to: 'b', label: 'HTTPS' }, { from: 'b', to: 'c' }],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const endsNear = (arrow, box, px = 12) => {
  const pts = absPoints(arrow);
  const k = bounds(box);
  const near = (p) => p[0] >= k.x - px && p[0] <= k.x + k.w + px && p[1] >= k.y - px && p[1] <= k.y + k.h + px;
  return near(pts[0]) || near(pts[pts.length - 1]);
};

test('reads a hand-drawn board: text on a box, arrows by proximity, labels, frames, notes, sketches', () => {
  const els = [
    makeElement({ id: 'frame', type: 'rect', x: 0, y: 0, w: 600, h: 300, ss: 'dashed' }, 1),
    makeElement({ id: 'cap', type: 'text', x: 10, y: 8, text: 'Backend' }, 2),
    makeElement({ id: 'api', type: 'rect', x: 40, y: 80, w: 160, h: 80 }, 3),
    makeElement({ id: 'apitext', type: 'text', x: 80, y: 105, text: 'API' }, 4),
    makeElement({ id: 'db', type: 'ellipse', x: 360, y: 80, w: 160, h: 80, label: 'DB' }, 5),
    // drawn by hand: ends a little short of both boxes
    makeElement({ id: 'arr', type: 'arrow', points: [[212, 120], [345, 121]] }, 6),
    makeElement({ id: 'lab', type: 'text', x: 250, y: 92, text: 'SQL' }, 7),
    makeElement({ id: 'loose', type: 'arrow', points: [[120, 170], [120, 400]] }, 8),
    makeElement({ id: 'note', type: 'text', x: 700, y: 500, text: 'todo: cache?' }, 9),
    makeElement({ id: 'sk', type: 'draw', points: [[100, 100], [130, 110], [150, 140]] }, 10),
  ];
  const g = inferGraph(els);
  const n = Object.fromEntries(g.nodes.map((x) => [x.id, x]));
  assert.equal(n.frame.frame, true);
  assert.equal(n.frame.label, 'Backend');
  assert.equal(n.api.label, 'API', 'text written on a box is its label');
  assert.equal(n.api.in, 'frame');
  const e = Object.fromEntries(g.edges.map((x) => [x.id, x]));
  assert.equal(e.arr.from, 'api');
  assert.equal(e.arr.to, 'db');
  assert.equal(e.arr.label, 'SQL');
  assert.equal(e.loose.from, 'api');
  assert.equal(e.loose.to, null);
  assert.deepEqual(e.loose.to_point, [120, 400]);
  assert.equal(g.notes.length, 1);
  assert.equal(g.notes[0].text, 'todo: cache?');
  assert.deepEqual(g.sketches[0].over, ['api']);
  const s = summarize(g);
  assert.match(s, /"API" \[api\] --> "DB" \[db\] labelled "SQL"/);
});

test('shapes can be named by id, key or the text on them', async () => {
  const { b, laid } = await boardWith(ABC);
  assert.equal(b.resolve('api'), laid.nodes.b);
  assert.equal(b.resolve('b'), laid.nodes.b);
  assert.equal(b.resolve('Datab'), laid.nodes.c, 'unique partial match');
  assert.throws(() => b.resolve('Nope'), /Nothing on the board is called "Nope"/);
});

test('arrows follow a box the user moves, and their labels come along', async () => {
  const { b, room, laid } = await boardWith(ABC);
  const api = room.elements.get(laid.nodes.b);
  room.userPut({ ...api, x: api.x + 300, y: api.y + 40 });
  await sleep(250);
  const moved = room.elements.get(laid.nodes.b);
  for (const e of laid.edges) assert.ok(endsNear(room.elements.get(e.id), moved), 'arrow re-attached to the moved box');
  const label = room.elements.get(laid.edges[0].label_id);
  const arrow = room.elements.get(laid.edges[0].id);
  const p = absPoints(arrow);
  const mid = { x: (p[0][0] + p[p.length - 1][0]) / 2, y: (p[0][1] + p[p.length - 1][1]) / 2 };
  assert.ok(Math.hypot(label.x - mid.x, label.y - mid.y) < 120, 'label moved with its arrow');
  // Following isn't Claude's work: nothing new to undo.
  assert.equal(b.history.length, 1);
});

test("edit_diagram builds on the user's edits: new node continues the flow, their styling stays", async () => {
  const { b, room, laid } = await boardWith(ABC);
  // The user recolours and relabels the database box, and draws a box of their own.
  const db = room.elements.get(laid.nodes.c);
  room.userPut({ ...db, label: 'Postgres', stroke: '#e03131', fill: '#ffc9c9', fillStyle: 'solid' });
  room.userPut(makeElement({ id: 'cache1', type: 'rect', x: 600, y: 200, w: 140, h: 70, label: 'Cache' }, 50));

  const r = await editDiagram(b, {
    add_nodes: [{ label: 'Backups' }],
    add_edges: [{ from: 'Postgres', to: 'Backups', label: 'nightly' }, { from: 'API', to: 'Cache' }],
  });
  const backups = room.elements.get(r.added.backups);
  const pg = room.elements.get(laid.nodes.c);
  assert.ok(backups.y > pg.y + pg.h, 'placed after Postgres along the top-to-bottom flow');
  for (const e of room.list()) if (e.id !== backups.id && ['rect', 'ellipse', 'diamond'].includes(e.type)) assert.ok(!overlaps(bounds(e), bounds(backups)), 'no overlap with ' + (e.label || e.id));
  assert.equal(pg.stroke, '#e03131', "the user's colour survived");
  assert.equal(pg.label, 'Postgres');
  assert.equal(r.connected.length, 2);
  const toCache = room.elements.get(r.connected[1].id);
  assert.ok(endsNear(toCache, room.elements.get('cache1')), 'connected to the box the user drew');
  assert.equal(b.meta.links.get(r.connected[1].id).to, 'cache1');
});

test('relayout slides boxes but keeps how they look', async () => {
  const { b, room, laid } = await boardWith(ABC);
  const api = room.elements.get(laid.nodes.b);
  room.userPut({ ...api, x: api.x + 500, stroke: '#2f9e44' });
  await sleep(250);
  const r = await editDiagram(b, { relayout: true, update_nodes: [{ ref: 'API', label: 'API gateway' }] });
  assert.ok(r.moved >= 1);
  const after = room.elements.get(laid.nodes.b);
  assert.equal(after.stroke, '#2f9e44', 'colour kept through the re-layout');
  assert.equal(after.label, 'API gateway');
  assert.ok(Math.abs(after.x - (api.x + 500)) > 100, 'it moved back into the layout');
  for (const e of laid.edges) assert.ok(endsNear(room.elements.get(e.id), room.elements.get(e.to === 'b' ? laid.nodes.b : laid.nodes.c)));
});

test("removing a box takes its arrows and labels; undo brings them back but never the user's edits", async () => {
  const { b, room, laid } = await boardWith(ABC);
  const before = room.elements.size;
  const r = await editDiagram(b, { remove: ['API'] });
  assert.equal(r.removed.length, 4, 'box, two arrows, one label');
  assert.equal(room.elements.size, before - 4);
  await b.undo(1, 'instant');
  assert.equal(room.elements.size, before);

  // Claude adds a node; the user then edits it; undo leaves the user's version.
  const r2 = await editDiagram(b, { add_nodes: [{ label: 'Queue' }], add_edges: [{ from: 'API', to: 'Queue' }] });
  const q = room.elements.get(r2.added.queue);
  room.userPut({ ...q, label: 'Job queue' });
  const u = await b.undo(1, 'instant');
  assert.ok(room.elements.has(r2.added.queue), "the user's edited box stays");
  assert.ok(!room.elements.has(r2.connected[0].id), 'the arrow nobody touched is undone');
  assert.deepEqual(u.kept, [r2.added.queue]);
});

test('changes since the last look say who did what, and leave out Claude’s own', async () => {
  const { b, room, laid } = await boardWith(ABC);
  room.userPut(makeElement({ id: 'mine', type: 'rect', x: 900, y: 0, w: 100, h: 60, label: 'Idea' }, 99));
  const api = room.elements.get(laid.nodes.b);
  room.userPut({ ...api, x: api.x + 10 });
  room.userDel(laid.nodes.a);
  await editDiagram(b, { add_nodes: [{ label: 'Mine too', near: 'Idea' }] });
  const ch = b.changesSinceLook();
  const by = Object.fromEntries(ch.map((c) => [c.id, c]));
  assert.equal(by.mine.change, 'added');
  assert.equal(by.mine.by, 'Nick');
  assert.equal(by[laid.nodes.b].change, 'moved');
  assert.equal(by[laid.nodes.a].change, 'deleted');
  assert.ok(!ch.some((c) => c.what.includes('Mine too')), "Claude's own change isn't reported back to it");
});

test('node keys are remembered on disk for the next session', async () => {
  const { b, laid } = await boardWith(ABC);
  await sleep(300);
  const saved = JSON.parse(readFileSync(join(stateDir, b.room.roomId + '.json'), 'utf8'));
  assert.equal(saved.keys.b, laid.nodes.b);
  assert.equal(Object.keys(saved.links).length, 2);
});

test('sequence diagrams: participants, messages, notes and blocks', () => {
  const seq = parseSequence(`sequenceDiagram
    autonumber
    actor U as User
    participant W as Web
    participant A as API
    U->>W: Click sign in
    W->>+A: POST /login
    alt good password
      A-->>W: 200 + session
    else bad password
      A-->>W: 401
    end
    Note over W,A: TLS the whole way
    W->>W: render
  `);
  assert.equal(seq.parts.length, 3);
  assert.equal(seq.parts[0].kind, 'actor');
  assert.equal(seq.rows.filter((r) => r.kind === 'msg').length, 5);
  assert.equal(seq.blocks[0].kind, 'alt');
  assert.equal(seq.blocks[0].splits.length, 1);
  assert.match(seq.rows[0].text, /^1\. Click sign in/);
  const laid = layoutSequence(seq, { x: 0, y: 0 }, 1);
  const arrows = laid.elements.filter((e) => e.type === 'arrow');
  assert.equal(arrows.length, 5);
  assert.equal(arrows.filter((a) => a.ss === 'dashed').length, 2);
  assert.ok(laid.elements.some((e) => e.type === 'text' && /alt: good password/.test(e.text)));
});

test('mind maps, ER and class diagrams parse and lay out', () => {
  const mm = layoutMindmap(
    parseMindmap(`mindmap
      root((Launch))
        Marketing
          Blog post
          Social
        Product
          Docs
        [Support]`),
    { x: 0, y: 0 },
    1,
  );
  assert.equal(mm.elements.filter((e) => e.type !== 'line').length, 7);
  assert.equal(mm.links.length, 6);

  const er = parseEr(`erDiagram
    CUSTOMER ||--o{ ORDER : places
    ORDER ||--|{ LINE_ITEM : contains
    CUSTOMER {
      string name
      string email UK
      int id PK
    }`);
  assert.equal(er.nodes.length, 3);
  assert.deepEqual(er.nodes.find((n) => n.id === 'CUSTOMER').entity.lines, ['name: string', 'email: string UK', 'id: int PK']);
  assert.equal(er.edges[0].label, 'places (1 : 0..n)');
  const laidEr = layoutDiagram(er, { x: 0, y: 0 }, 1);
  const first = laidEr.nodes.CUSTOMER;
  assert.equal(laidEr.parts[first].length, 3, 'title, rule and fields ride with the box');
  assert.ok(laidEr.elements.filter((e) => laidEr.parts[first].includes(e.id) || e.id === first).every((e) => e.g && e.g === laidEr.elements.find((x) => x.id === first).g), 'grouped');

  const cls = parseClass(`classDiagram
    Animal <|-- Duck
    Animal : +int age
    Animal: +isMammal()
    class Duck{
      +String beakColor
      +swim()
    }
    Duck "1" *-- "many" Feather : has`);
  assert.equal(cls.nodes.length, 3);
  const inh = cls.edges.find((e) => e.label === 'inherits');
  assert.deepEqual([inh.from, inh.to, inh.arrow], ['Duck', 'Animal', true]);
  assert.match(cls.edges.find((e) => e.to === 'Feather' || e.from === 'Feather').label, /1 : many/);
});

test('Claude can see it: the board renders to a PNG, and reads back as Mermaid', async () => {
  const { room } = await boardWith(ABC);
  const svg = toSvg(room.list(), { tags: true });
  assert.match(svg.svg, /<svg/);
  const png = toPng(svg, 800);
  assert.deepEqual(Array.from(png.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  const mm = toMermaid(room.list());
  const back = parseMermaid(mm);
  assert.equal(back.nodes.length, 3);
  assert.equal(back.edges.length, 2);
  assert.ok(back.edges.some((e) => e.label === 'HTTPS'));
});

test("arrows follow boxes on a board Claude didn't draw (learned from the drawing on join)", async () => {
  const room = new FakeRoom();
  // The user drew these before Claude joined, with no memory of them on this machine.
  room.elements.set('ua', makeElement({ id: 'ua', type: 'rect', x: 0, y: 0, w: 120, h: 60, label: 'Mine' }, 1));
  room.elements.set('ub', makeElement({ id: 'ub', type: 'rect', x: 300, y: 0, w: 120, h: 60, label: 'Yours' }, 2));
  room.elements.set('uarr', makeElement({ id: 'uarr', type: 'arrow', points: [[126, 30], [292, 30]] }, 3));
  room.elements.set('ulab', makeElement({ id: 'ulab', type: 'text', x: 180, y: 8, text: 'sends' }, 4));
  const b = new Board(room);
  b.speed = 'instant';
  b.markLooked();
  const ub = room.elements.get('ub');
  room.userPut({ ...ub, y: 300 });
  await sleep(250);
  assert.ok(endsNear(room.elements.get('uarr'), room.elements.get('ub')), 'the arrow followed');
  assert.ok(room.elements.get('ulab').y > 100, 'its label came along');

  // A new arrow the user draws is learned when it arrives.
  room.userPut(makeElement({ id: 'uarr2', type: 'arrow', points: [[60, 66], [60, 200]] }, 5));
  room.userPut(makeElement({ id: 'uc', type: 'ellipse', x: 0, y: 206, w: 120, h: 60, label: 'Later' }, 6));
  room.userPut({ ...room.elements.get('uarr2') }); // the page re-sends it once attached
  const uc = room.elements.get('uc');
  room.userPut({ ...uc, x: 500 });
  await sleep(250);
  assert.ok(endsNear(room.elements.get('uarr2'), room.elements.get('uc')), 'a newly drawn arrow follows too');
});

test('when the page already moved the arrows with the box (binding), Claude leaves them alone', async () => {
  const { b, room, laid } = await boardWith(ABC);
  const api = room.elements.get(laid.nodes.b);
  const arrow = room.elements.get(laid.edges[1].id);
  // The page moves the box and its arrow together, its own way.
  const movedArrow = { ...arrow, x: arrow.x + 300, stroke: arrow.stroke };
  room.userPut(movedArrow);
  room.userPut({ ...api, x: api.x + 300 });
  await sleep(250);
  assert.deepEqual(room.elements.get(laid.edges[1].id), movedArrow, "the page's version stands");
  // The other arrow wasn't touched by the page, so Claude still re-routes it (an older page).
  assert.ok(endsNear(room.elements.get(laid.edges[0].id), room.elements.get(laid.nodes.b)));
});

test('explicit bindings: Claude binds what it draws, reads what the user bound, and keeps pinned ends pinned', async () => {
  const { bindArrows, settledPoints } = await import('../src/bind.js');
  // What Claude draws comes out bound to the boxes it joins.
  const laid = layoutDiagram(ABC, { x: 0, y: 0 }, 1);
  bindArrows(laid.elements, laid.edges, () => null);
  for (const l of laid.edges) {
    const a = laid.elements.find((e) => e.id === l.id);
    assert.deepEqual([a.sb, a.eb], [{ id: l.from_id }, { id: l.to_id }]);
  }
  // edit_diagram's new connections are bound too.
  const { b, room, laid: l2 } = await boardWith(ABC);
  room.userPut(makeElement({ id: 'cache2', type: 'rect', x: 600, y: 200, w: 140, h: 70, label: 'Cache' }, 50));
  const r = await editDiagram(b, { add_edges: [{ from: 'API', to: 'Cache' }] });
  const conn = room.elements.get(r.connected[0].id);
  assert.deepEqual([conn.sb, conn.eb], [{ id: l2.nodes.b }, { id: 'cache2' }]);

  // The user binds an arrow end to a shape's left dot, drawn a little way off: the binding wins.
  room.userPut(makeElement({ id: 'far', type: 'rect', x: 900, y: 600, w: 100, h: 50, label: 'Far' }, 60));
  const pinned = makeElement({ id: 'pin', type: 'arrow', points: [[700, 245], [850, 400]], sb: { id: 'cache2' }, eb: { id: 'far', p: [0, 0.5] } }, 61);
  room.userPut(pinned);
  const e = b.graph().edges.find((x) => x.id === 'pin');
  assert.equal(e.from, 'cache2');
  assert.equal(e.to, 'far', 'bound end read from the binding, not the drawing');
  assert.equal(b.meta.links.get('pin').to, 'far');
  // When Claude moves the far box, the pinned end goes to its left-middle.
  const far = room.elements.get('far');
  const items = b.rerouteItems(['far'], new Map([['far', { ...far, x: 1200, y: 700 }]]));
  const moved = items.find((x) => x.id === 'pin');
  const pts = absPoints(moved);
  assert.deepEqual(pts[pts.length - 1].map(Math.round), [1194, 725]);
  assert.deepEqual([moved.sb, moved.eb], [pinned.sb, pinned.eb], 'bindings kept');
  assert.equal(settledPoints({ ...pinned, sb: { id: 'gone' }, eb: undefined }, (id) => room.elements.get(id)), null);
});
