import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aadFor, importKey, newRawKey, parseRoomLink, seal, unseal, unb64u } from '../src/crypto.js';
import { layoutDiagram, edgeOf } from '../src/layout.js';
import { parseMermaid } from '../src/mermaid.js';
import { makeElement, boundsOf } from '../src/shapes.js';

// The page's own unseal() (squigly.app, 2026-11-27), run on the browser APIs Node shares.
async function pageUnseal(key, chunks, aad) {
  const utf8 = new TextEncoder();
  const all = unb64u(chunks.join(''));
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: all.slice(0, 12), additionalData: utf8.encode(aad) }, key, all.slice(12)));
  const body = pt.slice(1);
  const bytes =
    pt[0] === 1 ? new Uint8Array(await new Response(new Blob([body]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()) : body;
  return JSON.parse(new TextDecoder().decode(bytes));
}

test('what we seal, the page opens (plain and compressed)', async () => {
  const raw = newRawKey();
  const key = await importKey(raw);
  const pageKey = await crypto.subtle.importKey('raw', unb64u(raw), { name: 'AES-GCM' }, false, ['decrypt']);
  const small = { t: 'Hi' };
  const big = makeElement({ type: 'rect', x: 10, y: 20, w: 200, h: 90, label: 'A label long enough that deflate kicks in for sure, yes' }, 1);
  for (const obj of [small, big]) {
    const aad = aadFor('abcdefghijkl', 'e', 'id1');
    const c = await seal(key, obj, aad);
    assert.ok(c.every((s) => s.length <= 64 && /^[A-Za-z0-9_-]+$/.test(s)));
    assert.deepEqual(await pageUnseal(pageKey, c, aad), obj);
    assert.deepEqual(await unseal(key, c, aad), obj);
  }
});

test('ciphertext is bound to its room, kind and id', async () => {
  const key = await importKey(newRawKey());
  const c = await seal(key, { a: 1 }, aadFor('roomroomroom', 'e', 'x'));
  await assert.rejects(unseal(key, c, aadFor('roomroomroom', 'e', 'y')));
  await assert.rejects(unseal(key, c, aadFor('otherroom000', 'e', 'x')));
});

test('room links parse', () => {
  assert.deepEqual(parseRoomLink('https://squigly.app/#room=abcdefghijkl0123,AAAAAAAAAAAAAAAAAAAAAA'), {
    roomId: 'abcdefghijkl0123',
    rawKey: 'AAAAAAAAAAAAAAAAAAAAAA',
  });
  assert.equal(parseRoomLink('https://squigly.app/'), null);
});

test('mermaid: shapes, labels, chains, & and subgraphs', () => {
  const d = parseMermaid(`flowchart LR
    %% a comment
    A[Browser] -->|HTTPS| B(Edge)
    B --> C{Cached?} -- yes --> D((Done))
    C -.->|no| E[Origin] ==> D
    F & G --- E
    subgraph cloud [The cloud]
      E
      H["Quoted: label"]
    end
    classDef x fill:#fff
  `);
  assert.equal(d.direction, 'LR');
  const byId = Object.fromEntries(d.nodes.map((n) => [n.id, n]));
  assert.equal(byId.A.label, 'Browser');
  assert.equal(byId.C.shape, 'diamond');
  assert.equal(byId.D.shape, 'ellipse');
  assert.equal(byId.H.label, 'Quoted: label');
  const e = (a, b) => d.edges.find((x) => x.from === a && x.to === b);
  assert.equal(e('A', 'B').label, 'HTTPS');
  assert.equal(e('C', 'D').label, 'yes');
  assert.equal(e('C', 'E').style, 'dashed');
  assert.equal(e('E', 'D').style, 'thick');
  assert.equal(e('F', 'E').arrow, false);
  assert.ok(e('G', 'E'));
  assert.deepEqual(d.groups[0].nodes.sort(), ['E', 'H']);
  assert.equal(d.groups[0].label, 'The cloud');
});

test('mermaid: other diagram types are refused', () => {
  assert.throws(() => parseMermaid('sequenceDiagram\n A->>B: hi'), /flowcharts/);
});

test('layout: boxes do not overlap, arrows start and end on outlines', () => {
  const laid = layoutDiagram(
    {
      direction: 'TB',
      nodes: [
        { id: 'a', label: 'Start', shape: 'ellipse' },
        { id: 'b', label: 'Is the cache warm?', shape: 'diamond' },
        { id: 'c', label: 'Serve from cache' },
        { id: 'd', label: 'Render the page from the datafile and store it', color: 'blue' },
      ],
      edges: [
        { from: 'a', to: 'b' },
        { from: 'b', to: 'c', label: 'yes' },
        { from: 'b', to: 'd', label: 'no' },
        { from: 'd', to: 'c' },
      ],
      groups: [{ id: 'g1', label: 'Server', nodes: ['c', 'd'] }],
    },
    { x: 100, y: 50 },
    1,
  );
  const boxes = laid.elements.filter((e) => ['rect', 'ellipse', 'diamond'].includes(e.type) && e.label);
  assert.equal(boxes.length, 4);
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
      assert.ok(apart, `${a.label} overlaps ${b.label}`);
    }
  const all = boundsOf(laid.elements);
  assert.ok(Math.abs(all.x - 100) < 1 && Math.abs(all.y - 50) < 12, 'placed at the origin');
  for (const edge of laid.edges) {
    const arrow = laid.elements.find((e) => e.id === edge.id);
    assert.equal(arrow.type, 'arrow');
    assert.ok(arrow.points.length >= 2 && arrow.points.length <= 64);
    assert.deepEqual(arrow.points[0], [0, 0], 'points are relative to x,y');
  }
  assert.ok(laid.nodes.a && laid.edges.length === 4 && laid.groups.g1.length === 2);
});

test('edgeOf lands on the outline of each shape', () => {
  const box = { type: 'rect', x: 0, y: 0, w: 100, h: 50 };
  assert.deepEqual(edgeOf(box, [500, 25]), [100, 25]);
  const ell = { type: 'ellipse', x: 0, y: 0, w: 100, h: 50 };
  assert.deepEqual(edgeOf(ell, [50, 500]).map(Math.round), [50, 50]);
  const dia = { type: 'diamond', x: 0, y: 0, w: 100, h: 100 };
  const p = edgeOf(dia, [500, 500]);
  assert.ok(Math.abs(p[0] - 75) < 0.01 && Math.abs(p[1] - 75) < 0.01);
});

test('elements match what the page accepts', () => {
  const t = makeElement({ type: 'text', x: 1, y: 2, text: 'hi', color: 'red' }, 3);
  assert.equal(t.stroke, '#e03131');
  assert.equal(t.ff, 'hand');
  const a = makeElement({ type: 'arrow', points: [[10, 10], [110, 60]] }, 4);
  assert.deepEqual(a.points, [[0, 0], [100, 50]]);
  assert.equal(a.x, 10);
  assert.ok(!('w' in a));
  assert.match(a.id, /^[a-z0-9]{12}$/);
  assert.throws(() => makeElement({ type: 'star' }, 1));
});

test('diagrams draw in reading order: an edge right after both its ends, frames before their nodes', () => {
  const laid = layoutDiagram(
    {
      direction: 'LR',
      nodes: [{ id: 'c' }, { id: 'a' }, { id: 'b' }],
      edges: [{ from: 'a', to: 'b', label: 'x' }, { from: 'b', to: 'c' }],
      groups: [{ id: 'g', label: 'G', nodes: ['b'] }],
    },
    { x: 0, y: 0 },
    1,
  );
  const names = laid.elements.map((e) => e.label || e.text || e.type);
  assert.deepEqual(names, ['a', 'rect', 'G', 'b', 'arrow', 'x', 'c', 'arrow']);
  // z order still stacks frames under nodes under edges
  const z = Object.fromEntries(laid.elements.map((e) => [e.label || e.text || e.id, e.z]));
  assert.ok(z.G > laid.elements.find((e) => e.type === 'rect' && !e.label).z && z.a > z.G);
});

test('closed lines: a filled triangle stays a shape, not a connector', async () => {
  const { isClosed } = await import('../src/shapes.js');
  const { inferGraph } = await import('../src/graph.js');
  const { toSvg } = await import('../src/render.js');
  const tri = makeElement({ type: 'line', points: [[0, 100], [50, 0], [100, 100]], fill: 'red', fill_style: 'solid' }, 1);
  assert.equal(tri.points.length, 4);
  assert.deepEqual(tri.points[3], tri.points[0]);
  assert.ok(isClosed(tri));
  assert.equal(tri.fill, '#ffc9c9');
  assert.equal(tri.fillStyle, 'solid');
  const open = makeElement({ type: 'line', points: [[0, 0], [100, 0]] }, 2);
  assert.ok(!isClosed(open));
  assert.equal(open.fill, undefined);
  assert.throws(() => makeElement({ type: 'line', points: [[0, 0], [9, 9]], closed: true }, 3));
  const a = makeElement({ type: 'rect', x: -200, y: 0, w: 80, h: 60, label: 'A' }, 4);
  const b = makeElement({ type: 'rect', x: 300, y: 0, w: 80, h: 60, label: 'B' }, 5);
  const g = inferGraph([a, b, tri]);
  assert.equal(g.edges.length, 0);
  assert.equal(g.sketches.length, 1);
  assert.equal(g.sketches[0].closed_shape, true);
  const { svg } = toSvg([tri]);
  assert.match(svg, /<polygon [^>]*fill="#ffc9c9"/);
});
