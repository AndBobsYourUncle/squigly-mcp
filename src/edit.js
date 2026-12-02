// Changing a diagram that's already on the board, as operations on what's there now:
// add nodes next to the ones they connect to, connect shapes, relabel or restyle, remove,
// and optionally re-arrange with boxes sliding to their new places. Whatever the user moved,
// restyled or relabelled stays that way: only what an operation names is touched, and a
// re-layout changes positions, never looks.

import { bindArrows } from './bind.js';
import { BOXY, absPoints, center, findSpot } from './geom.js';
import { connect, placeEdgeLabel, runDagre, shapeName } from './layout.js';
import { PALETTE, bounds, boundsOf, makeElement, sizeForLabel } from './shapes.js';

const GAP = 90;
const DIRS = { TB: [0, 1], BT: [0, -1], LR: [1, 0], RL: [-1, 0] };

function boxOf(e) {
  const b = bounds(e);
  return { ...e, x: b.x, y: b.y, w: b.w, h: b.h };
}

/** Which way the existing arrows mostly run, so new nodes continue the flow. */
export function flowDirection(board, g) {
  let sx = 0;
  let sy = 0;
  for (const e of g.edges) {
    if (!e.from || !e.to) continue;
    const a = center(bounds(board.get(e.from)));
    const b = center(bounds(board.get(e.to)));
    sx += b.x - a.x;
    sy += b.y - a.y;
  }
  if (!sx && !sy) return 'TB';
  if (Math.abs(sx) > Math.abs(sy)) return sx > 0 ? 'LR' : 'RL';
  return sy > 0 ? 'TB' : 'BT';
}

const slug = (s) =>
  String(s || 'node')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 24) || 'node';

/**
 * @param {import('./board.js').Board} board
 * @param {object} args  see the edit_diagram tool's schema in server.js
 */
export async function editDiagram(board, args) {
  const tx = board.begin('edit_diagram');
  const result = { added: {}, connected: [], updated: [], removed: [], moved: 0 };
  let g = board.graph();
  const dir = args.direction || flowDirection(board, g);
  const dv = DIRS[dir] || DIRS.TB;
  let z = board.room.nextZ();
  const items = [];
  const obstacles = () => board.drawing().map((e) => bounds(e)).concat(items.filter((e) => !e.del).map((e) => bounds(e)));

  // 1. Removals: a box takes its arrows, their labels, and the text written in it along.
  const removeIds = new Set();
  for (const ref of args.remove || []) {
    const id = board.resolve(ref, g);
    removeIds.add(id);
    const node = g.nodes.find((n) => n.id === id);
    if (node) {
      for (const t of node.text_ids || []) removeIds.add(t);
      if (node.caption_id) removeIds.add(node.caption_id);
      for (const p of board.meta.parts.get(id) || []) removeIds.add(p);
      for (const e of g.edges) if (e.from === id || e.to === id) {
        removeIds.add(e.id);
        for (const l of e.label_ids || []) removeIds.add(l);
      }
    }
    const edge = g.edges.find((e) => e.id === id);
    if (edge) for (const l of edge.label_ids || []) removeIds.add(l);
  }
  for (const id of removeIds) items.push({ del: id });
  result.removed = Array.from(removeIds);

  // 2. Changes to what's there: only the fields named.
  for (const u of args.update_nodes || []) {
    const id = board.resolve(u.ref, g);
    const cur = board.get(id);
    const spec = { ...cur };
    if (cur.points) spec.points = absPoints(cur);
    if (u.label !== undefined) {
      if (cur.type === 'text') spec.text = u.label;
      else spec.label = u.label;
    }
    if (u.shape && BOXY.has(cur.type)) spec.type = shapeName(u.shape);
    if (u.color) {
      const pal = PALETTE[u.color];
      spec.stroke = pal ? pal.stroke : u.color;
      if (pal && BOXY.has(cur.type) && u.fill === undefined) {
        spec.fill = pal.fill;
        spec.fillStyle = 'solid';
      }
    }
    if (u.fill !== undefined) spec.fill = PALETTE[u.fill] ? PALETTE[u.fill].fill : u.fill;
    if (u.style) spec.ss = u.style;
    // A longer label may need a bigger box (grow only, keeping its middle).
    if (u.label !== undefined && BOXY.has(spec.type)) {
      const need = sizeForLabel(u.label, spec.type, spec.fs || 20);
      if (need.w > cur.w || need.h > cur.h) {
        const c = center(bounds(cur));
        spec.w = Math.max(cur.w, need.w);
        spec.h = Math.max(cur.h, need.h);
        spec.x = c.x - spec.w / 2;
        spec.y = c.y - spec.h / 2;
      }
    }
    items.push(makeElement(spec, cur.z));
    result.updated.push(id);
  }

  // 3. New nodes, each placed next to what it connects to, in the flow's direction.
  const newEls = new Map(); // key -> element
  const edgesSpec = args.add_edges || [];
  const lookup = (ref) => {
    if (newEls.has(ref)) return newEls.get(ref);
    const id = board.resolve(ref, g);
    if (removeIds.has(id)) throw new Error(`"${ref}" is being removed in this same edit`);
    return items.find((e) => e.id === id && !e.del) || board.get(id);
  };
  const tryLookup = (ref) => {
    try {
      return lookup(ref);
    } catch {
      return null;
    }
  };
  // Edges naming a node that isn't drawn yet wait for it (never for a look-alike already there).
  const pending = new Set((args.add_nodes || []).flatMap((n) => [n.key, n.label, slug(n.label)].filter(Boolean)));
  const drawnEdges = new Set();
  for (const n of args.add_nodes || []) {
    let key = n.key || slug(n.label);
    if (newEls.has(key) || (board.meta.keys.has(key) && board.has(board.meta.keys.get(key)))) {
      if (n.key) throw new Error(`A node "${n.key}" is already on the board; change it with update_nodes or pick another key`);
      let i = 2;
      while (newEls.has(key + '_' + i) || (board.meta.keys.has(key + '_' + i) && board.has(board.meta.keys.get(key + '_' + i)))) i++;
      key = key + '_' + i;
    }
    const shape = shapeName(n.shape);
    const size = sizeForLabel(n.label ?? key, shape, 20);
    const w = n.width || size.w;
    const h = n.height || size.h;

    // What to put it next to: `near`, else the first connection to something already placed.
    let anchor = null;
    let side = n.side;
    if (n.near) anchor = boxOf(lookup(n.near));
    else {
      for (const e of edgesSpec) {
        const me = (r) => r === key || r === n.key || r === n.label;
        if (me(e.to) && !me(e.from)) {
          const a = tryLookup(e.from);
          if (a) {
            anchor = boxOf(a);
            side = side || 'after';
            break;
          }
        }
        if (me(e.from) && !me(e.to)) {
          const a = tryLookup(e.to);
          if (a) {
            anchor = boxOf(a);
            side = side || 'before';
            break;
          }
        }
      }
    }
    let prefer;
    if (anchor) {
      const v = sideVector(side || 'after', dv);
      const c = center(anchor);
      const reach = Math.abs(v[0]) * (anchor.w / 2 + GAP + w / 2) + Math.abs(v[1]) * (anchor.h / 2 + GAP + h / 2);
      prefer = { x: c.x + v[0] * reach - w / 2, y: c.y + v[1] * reach - h / 2 };
    } else {
      const all = boundsOf(board.drawing().concat(Array.from(newEls.values())));
      prefer = all ? { x: all.x + all.w + 160, y: all.y } : { x: 0, y: 0 };
    }
    const at = findSpot(w, h, { x: Math.round(prefer.x), y: Math.round(prefer.y) }, obstacles(), 36);
    const pal = PALETTE[n.color];
    const el = makeElement(
      {
        type: shape,
        x: at.x,
        y: at.y,
        w,
        h,
        label: n.label ?? key,
        stroke: pal ? pal.stroke : n.color,
        fill: n.fill ? (PALETTE[n.fill] ? PALETTE[n.fill].fill : n.fill) : pal ? pal.fill : undefined,
        fill_style: n.fill || pal ? 'solid' : undefined,
      },
      z++,
    );
    newEls.set(key, el);
    if (n.key && n.key !== key) newEls.set(n.key, el);
    if (n.label && !newEls.has(n.label)) newEls.set(n.label, el);
    result.added[key] = el.id;
    items.push(el);
    // Its arrows to things already placed go right after it, so it reads as it's built.
    pushEdges();
  }

  // 4. Connections (any not drawn with their nodes above).
  function pushEdges() {
    edgesSpec.forEach((e, i) => {
      if (drawnEdges.has(i)) return;
      if ((pending.has(e.from) && !newEls.has(e.from)) || (pending.has(e.to) && !newEls.has(e.to))) return;
      const A = tryLookup(e.from);
      const B = tryLookup(e.to);
      if (!A || !B) return;
      drawnEdges.add(i);
      const pts = connect(boxOf(A), boxOf(B));
      const pal = PALETTE[e.color];
      const arrow = makeElement(
        {
          type: e.arrow === false ? 'line' : 'arrow',
          points: pts,
          ss: ['dashed', 'dotted'].includes(e.style) ? e.style : 'solid',
          sw: e.style === 'thick' ? 3.5 : 2,
          stroke: pal ? pal.stroke : e.color,
        },
        z++,
      );
      items.push(arrow);
      const entry = { id: arrow.id, from: A.id, to: B.id };
      if (e.label) {
        const at = placeEdgeLabel(e.label, pts);
        const t = makeElement({ type: 'text', x: at.x, y: at.y, text: e.label, fs: 16, stroke: pal ? pal.stroke : '#868e96' }, z++);
        items.push(t);
        entry.label_id = t.id;
      }
      result.connected.push(entry);
    });
  }
  pushEdges();
  edgesSpec.forEach((e, i) => {
    if (!drawnEdges.has(i)) lookup(e.from) && lookup(e.to); // throws a clear "nothing called" error
  });

  // Arrows already attached to boxes we restyled or resized follow them.
  const changedBoxes = items.filter((e) => !e.del && BOXY.has(e.type) && board.has(e.id)).map((e) => e.id);
  const overrides = new Map(items.filter((e) => !e.del).map((e) => [e.id, e]));
  const follow = board.rerouteItems(changedBoxes, overrides).filter((e) => !removeIds.has(e.id));

  bindArrows(items, result.connected, (id) => board.get(id));
  const missed = await board.apply(tx, [...items, ...follow], args.speed);
  for (const [key, el] of newEls) if (result.added[key] === el.id) board.meta.setKey(key, el.id);
  for (const c of result.connected) board.meta.link(c.id, c.from, c.to, c.label_id ? [c.label_id] : []);

  // 5. Re-arrange: everything connected to what changed slides into a fresh layout.
  if (args.relayout) {
    g = board.graph();
    const touched = new Set([...Object.values(result.added), ...result.updated, ...result.connected.flatMap((c) => [c.from, c.to])]);
    result.moved = await relayout(board, tx, g, touched, dir, args.spacing, args.speed);
  }
  board.commit(tx);
  if (missed) result.warning = `${missed} changes weren't confirmed by the room yet; they keep retrying.`;
  return result;
}

function sideVector(side, dv) {
  switch (side) {
    case 'before':
      return [-dv[0], -dv[1]];
    case 'right':
      return [1, 0];
    case 'left':
      return [-1, 0];
    case 'below':
      return [0, 1];
    case 'above':
      return [0, -1];
    default:
      return dv;
  }
}

/**
 * Lays out the connected part of the diagram around `touched` again and slides each box to
 * its new place over a few frames, arrows following. Frames and their boxes keep their
 * look; only positions change. Returns how many boxes moved.
 */
export async function relayout(board, tx, g, touched, dir, spacing, speed) {
  // The connected component(s) containing anything touched, without frames.
  const adj = new Map();
  for (const e of g.edges) {
    if (!e.from || !e.to) continue;
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from).add(e.to);
    adj.get(e.to).add(e.from);
  }
  const isNode = new Map(g.nodes.filter((n) => !n.frame).map((n) => [n.id, n]));
  const comp = new Set();
  const stack = Array.from(touched).filter((id) => isNode.has(id));
  if (!stack.length && touched.size === 0) for (const id of isNode.keys()) stack.push(id);
  while (stack.length) {
    const id = stack.pop();
    if (comp.has(id) || !isNode.has(id)) continue;
    comp.add(id);
    for (const n of adj.get(id) || []) stack.push(n);
  }
  if (comp.size < 2) return 0;
  const nodes = Array.from(comp).map((id) => {
    const b = bounds(board.get(id));
    return { id, w: b.w, h: b.h, shape: board.get(id).type };
  });
  const edges = g.edges.filter((e) => comp.has(e.from) && comp.has(e.to) && e.from !== e.to);
  const laid = runDagre({ nodes, edges: edges.map((e) => ({ from: e.from, to: e.to, label: e.label })), direction: dir, spacing });

  // Keep the diagram where it was: its old top-left stays put.
  const old = boundsOf(Array.from(comp).map((id) => board.get(id)));
  const target = new Map();
  for (const [id, p] of laid.nodes) target.set(id, { x: old.x + p.x, y: old.y + p.y });

  const moving = Array.from(comp).filter((id) => {
    const b = bounds(board.get(id));
    const t = target.get(id);
    return Math.abs(b.x - t.x) > 1 || Math.abs(b.y - t.y) > 1;
  });
  if (!moving.length) return 0;

  // Everything the slide touches, recorded once for undo.
  const parts = (id) => board.meta.parts.get(id) || [];
  const textIn = (id) => g.nodes.find((n) => n.id === id)?.text_ids || [];
  const ride = (id) => Array.from(new Set([...parts(id), ...textIn(id)]));
  for (const id of moving) for (const x of [id, ...ride(id)]) if (!tx.before.has(x)) tx.before.set(x, JSON.parse(JSON.stringify(board.get(x))));
  for (const e of edges) for (const x of [e.id, ...(e.label_ids || [])]) if (!tx.before.has(x) && board.get(x)) tx.before.set(x, JSON.parse(JSON.stringify(board.get(x))));

  const start = new Map(moving.map((id) => [id, bounds(board.get(id))]));
  const originals = new Map([...moving, ...moving.flatMap(ride)].map((id) => [id, board.get(id)]));
  const edgeOriginals = new Map(edges.flatMap((e) => [e.id, ...(e.label_ids || [])]).map((id) => [id, board.get(id)]));
  const pace = { instant: 0, fast: 120, normal: 300, slow: 600 }[speed || board.speed] ?? 300;
  const frames = pace ? Math.max(4, Math.min(10, Math.round(pace / 40))) : 1;

  const shifted = (id, ddx, ddy) => {
    const e = originals.get(id);
    if (e.points) return makeElement({ ...e, points: absPoints(e).map((p) => [p[0] + ddx, p[1] + ddy]) }, e.z);
    return { ...e, x: Math.round((e.x + ddx) * 100) / 100, y: Math.round((e.y + ddy) * 100) / 100 };
  };

  for (let f = 1; f <= frames; f++) {
    const t = f / frames;
    const k = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
    const now = new Map();
    const els = [];
    for (const id of moving) {
      const s = start.get(id);
      const d = target.get(id);
      const ddx = (d.x - s.x) * k;
      const ddy = (d.y - s.y) * k;
      const el = shifted(id, ddx, ddy);
      now.set(id, el);
      els.push(el);
      for (const r of ride(id)) els.push(shifted(r, ddx, ddy));
    }
    const at = (id) => now.get(id) || board.get(id);
    edges.forEach((e, i) => {
      const arrow = edgeOriginals.get(e.id);
      if (!arrow) return;
      // Straight while sliding; the layout's own route on the last frame.
      const pts =
        f === frames
          ? laid.edges[i].points.map((p) => [p[0] + old.x, p[1] + old.y])
          : connect(boxOf(at(e.from)), boxOf(at(e.to)));
      els.push(makeElement({ ...arrow, points: pts }, arrow.z));
      const labs = (e.label_ids || []).map((id) => edgeOriginals.get(id)).filter(Boolean);
      if (labs.length) {
        const l0 = labs[0];
        const p = placeEdgeLabel(l0.text, pts, l0.fs || 16);
        const oldPts = absPoints(arrow);
        const was = placeEdgeLabel(l0.text, oldPts, l0.fs || 16);
        // Keep where the user nudged the label to, relative to where it would go.
        for (const l of labs) els.push({ ...l, x: Math.round((p.x + (l.x - was.x)) * 100) / 100, y: Math.round((p.y + (l.y - was.y)) * 100) / 100 });
      }
    });
    if (f === frames) {
      await board.apply(tx, els, 'instant');
    } else {
      for (const el of els) await board.room.stage(el);
      await board.room.drained();
      await new Promise((r) => setTimeout(r, Math.max(0, pace / frames - 20)));
    }
  }
  return moving.length;
}
