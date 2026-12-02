// Nodes + edges -> placed Squigly elements, laid out by dagre (layered, like Mermaid's
// flowcharts). Claude names the boxes and how they connect; this picks every coordinate.
// runDagre() is the layout alone, also used to re-arrange a diagram already on the board.

import dagre from '@dagrejs/dagre';
import { midpoint } from './geom.js';
import { makeElement, measureText, newId, sizeForLabel, PALETTE } from './shapes.js';

const SHAPES = { rect: 'rect', box: 'rect', ellipse: 'ellipse', circle: 'ellipse', oval: 'ellipse', diamond: 'diamond', decision: 'diamond' };
export const shapeName = (s) => SHAPES[String(s || 'rect').toLowerCase()] || 'rect';

/**
 * Lays out boxes of known size. Positions come back as top-left corners, the whole layout
 * starting at (0, 0); edge paths come back with their ends snapped to the shapes' outlines.
 *
 * @param {{ nodes: {id:string,w:number,h:number,shape?:string}[], edges: {from:string,to:string,label?:string}[], groups?: {id:string,nodes:string[]}[], direction?: string, spacing?: number }} spec
 */
export function runDagre(spec) {
  const groups = spec.groups || [];
  const spacing = typeof spec.spacing === 'number' ? Math.max(0.5, Math.min(3, spec.spacing)) : 1;
  const g = new dagre.graphlib.Graph({ compound: groups.length > 0, multigraph: true });
  const rankdir = ['TB', 'LR', 'BT', 'RL'].includes(spec.direction) ? spec.direction : 'TB';
  g.setGraph({ rankdir, nodesep: 60 * spacing, ranksep: 80 * spacing, edgesep: 20 * spacing, marginx: 0, marginy: 0 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of spec.nodes) g.setNode('n:' + n.id, { width: n.w, height: n.h });
  for (const grp of groups) {
    g.setNode('g:' + grp.id, { paddingTop: 40 });
    for (const nid of grp.nodes || []) g.setParent('n:' + nid, 'g:' + grp.id);
  }
  spec.edges.forEach((e, i) => {
    const label = { minlen: 1 };
    if (e.label) {
      const m = measureText(e.label, 16);
      Object.assign(label, { label: e.label, width: m.w, height: m.h + 8, labelpos: 'c' });
    }
    g.setEdge('n:' + e.from, 'n:' + e.to, label, 'e' + i);
  });
  dagre.layout(g);

  let minX = Infinity;
  let minY = Infinity;
  for (const v of g.nodes()) {
    const n = g.node(v);
    if (!n || n.width === undefined) continue;
    minX = Math.min(minX, n.x - n.width / 2);
    minY = Math.min(minY, n.y - n.height / 2 - (v.startsWith('g:') ? 30 : 0));
  }
  const nodes = new Map();
  const shapes = new Map(spec.nodes.map((n) => [n.id, n]));
  for (const n of spec.nodes) {
    const b = g.node('n:' + n.id);
    nodes.set(n.id, { x: b.x - b.width / 2 - minX, y: b.y - b.height / 2 - minY, w: b.width, h: b.height });
  }
  const groupBoxes = new Map();
  for (const grp of groups) {
    const b = g.node('g:' + grp.id);
    if (b && b.width !== undefined) groupBoxes.set(grp.id, { x: b.x - b.width / 2 - minX, y: b.y - b.height / 2 - minY - 10, w: b.width, h: b.height + 10 });
  }
  const edges = spec.edges.map((e, i) => {
    const ge = g.edge({ v: 'n:' + e.from, w: 'n:' + e.to, name: 'e' + i });
    let pts = (ge && ge.points ? ge.points : []).map((p) => [p.x - minX, p.y - minY]);
    const a = { ...nodes.get(e.from), type: shapeName(shapes.get(e.from).shape) };
    const b = { ...nodes.get(e.to), type: shapeName(shapes.get(e.to).shape) };
    if (e.from === e.to) pts = loopPoints(a);
    else if (pts.length < 2) pts = connect(a, b);
    else {
      // dagre clips to each node's bounding box; snap the ends onto the real outline.
      pts[0] = edgeOf(a, pts[1], 4);
      pts[pts.length - 1] = edgeOf(b, pts[pts.length - 2], 6);
    }
    return { points: pts };
  });
  return { nodes, edges, groups: groupBoxes, rankdir };
}

/**
 * @param {{
 *   nodes: { id: string, label?: string, shape?: string, color?: string, fill?: string, fill_style?: string, width?: number, height?: number, entity?: { title: string, lines: string[] } }[],
 *   edges?: { from: string, to: string, label?: string, style?: string, arrow?: boolean, color?: string }[],
 *   groups?: { id: string, label?: string, nodes: string[], color?: string }[],
 *   direction?: 'TB'|'LR'|'BT'|'RL',
 *   spacing?: number,
 *   font?: string,
 * }} spec
 * @param {{ x: number, y: number }} origin top-left corner for the diagram
 * @param {number} z0 first z order to use
 */
export function layoutDiagram(spec, origin, z0) {
  const nodes = spec.nodes || [];
  const edges = spec.edges || [];
  const groups = spec.groups || [];
  if (!nodes.length) throw new Error('A diagram needs at least one node');
  const ids = new Set();
  for (const n of nodes) {
    if (!n.id) throw new Error('Every node needs an id');
    if (ids.has(n.id)) throw new Error('Duplicate node id ' + n.id);
    ids.add(n.id);
  }
  for (const e of edges) {
    if (!ids.has(e.from)) throw new Error(`Edge from unknown node "${e.from}"`);
    if (!ids.has(e.to)) throw new Error(`Edge to unknown node "${e.to}"`);
  }
  const groupIds = new Set();
  for (const grp of groups) {
    if (!grp.id || groupIds.has(grp.id) || ids.has(grp.id)) throw new Error('Each group needs its own id: ' + grp.id);
    groupIds.add(grp.id);
    for (const nid of grp.nodes || []) if (!ids.has(nid)) throw new Error(`Group "${grp.id}" lists unknown node "${nid}"`);
  }

  const fs = 20;
  const sized = nodes.map((n) => {
    if (n.entity) {
      const s = entitySize(n.entity);
      return { id: n.id, w: n.width || s.w, h: n.height || s.h, shape: 'rect' };
    }
    const shape = shapeName(n.shape);
    const size = sizeForLabel(n.label ?? n.id, shape, fs);
    return { id: n.id, w: n.width || size.w, h: n.height || size.h, shape };
  });
  const laid = runDagre({ nodes: sized, edges, groups, direction: spec.direction, spacing: spec.spacing });
  const dx = origin.x;
  const dy = origin.y;

  let z = z0;
  const out = [];
  const nodeEls = {};
  const edgeEls = [];
  const groupEls = {};
  const parts = {};

  // Groups first, so they sit behind their nodes.
  for (const grp of groups) {
    const b = laid.groups.get(grp.id);
    if (!b) continue;
    const stroke = PALETTE[grp.color] ? PALETTE[grp.color].stroke : '#868e96';
    const frame = makeElement({ type: 'rect', x: b.x + dx, y: b.y + dy, w: b.w, h: b.h, stroke, ss: 'dashed', rough: 0.5, sw: 1.5 }, z++);
    out.push(frame);
    const ids2 = [frame.id];
    if (grp.label) {
      const t = makeElement({ type: 'text', x: frame.x + 10, y: frame.y + 8, text: grp.label, fs: 18, stroke }, z++);
      out.push(t);
      ids2.push(t.id);
    }
    groupEls[grp.id] = ids2;
  }

  const placed = {};
  for (const n of nodes) {
    const b = laid.nodes.get(n.id);
    const pal = PALETTE[n.color];
    if (n.entity) {
      const els = entityElements(n.entity, { x: b.x + dx, y: b.y + dy, w: b.w, h: b.h }, pal, z);
      z += els.length;
      out.push(...els);
      nodeEls[n.id] = els[0].id;
      placed[n.id] = els[0];
      parts[els[0].id] = els.slice(1).map((e) => e.id);
      continue;
    }
    const el = makeElement(
      {
        type: shapeName(n.shape),
        x: b.x + dx,
        y: b.y + dy,
        w: b.w,
        h: b.h,
        label: n.label ?? n.id,
        stroke: pal ? pal.stroke : n.color,
        fill: n.fill ?? (pal ? pal.fill : undefined),
        fill_style: n.fill_style ?? (n.fill || pal ? 'solid' : undefined),
        ff: spec.font,
        fs,
      },
      z++,
    );
    out.push(el);
    nodeEls[n.id] = el.id;
    placed[n.id] = el;
  }

  edges.forEach((e, i) => {
    const pts = laid.edges[i].points.map((p) => [p[0] + dx, p[1] + dy]);
    const pal = PALETTE[e.color];
    const style = ['dashed', 'dotted'].includes(e.style) ? e.style : 'solid';
    const line = makeElement(
      { type: e.arrow === false ? 'line' : 'arrow', points: pts, ss: style, stroke: pal ? pal.stroke : e.color, rough: 1, sw: e.style === 'thick' ? 3.5 : 2 },
      z++,
    );
    out.push(line);
    const entry = { from: e.from, to: e.to, id: line.id, from_id: placed[e.from].id, to_id: placed[e.to].id };
    if (e.label) {
      const at = placeEdgeLabel(e.label, pts);
      const t = makeElement({ type: 'text', x: at.x, y: at.y, text: e.label, fs: 16, stroke: pal ? pal.stroke : '#868e96' }, z++);
      out.push(t);
      entry.label_id = t.id;
    }
    edgeEls.push(entry);
  });

  return {
    elements: readingOrder(out, nodes, edgeEls, groups, groupEls, placed, laid.rankdir, parts),
    nodes: nodeEls,
    edges: edgeEls,
    groups: groupEls,
    parts,
  };
}

/** Where an arrow's label goes: above its middle when it runs sideways, beside it when it runs up or down. */
export function placeEdgeLabel(text, pts, fs = 16) {
  const m = midpoint(pts);
  const sz = measureText(text, fs);
  const horizontal = Math.abs(m.dir[0]) >= Math.abs(m.dir[1]);
  return horizontal ? { x: m.x - sz.w / 2, y: m.y - sz.h - 6 } : { x: m.x + 10, y: m.y - sz.h / 2 };
}

// ---------------------------------------------------------------- entity boxes (ER / class)

const ENTITY_FS = 15;
const ENTITY_TITLE_FS = 20;
const MAX_ENTITY_LINES = 24;

function entityLines(entity) {
  const lines = (entity.lines || []).map((l) => String(l).slice(0, 60));
  if (lines.length > MAX_ENTITY_LINES) return [...lines.slice(0, MAX_ENTITY_LINES - 1), `... ${lines.length - MAX_ENTITY_LINES + 1} more`];
  return lines;
}

export function entitySize(entity) {
  const lines = entityLines(entity);
  const title = measureText(entity.title, ENTITY_TITLE_FS);
  const body = lines.length ? measureText(lines.join('\n'), ENTITY_FS, 0.62) : { w: 0, h: 0 };
  return { w: Math.round(Math.max(140, title.w + 40, body.w + 32)), h: Math.round(title.h + 24 + (lines.length ? body.h + 18 : 0)) };
}

/** A box with a title, a rule under it and its fields, grouped so it moves as one. */
export function entityElements(entity, b, pal, z) {
  const g = newId().slice(0, 10);
  const stroke = pal ? pal.stroke : undefined;
  const lines = entityLines(entity);
  const box = makeElement({ type: 'rect', x: b.x, y: b.y, w: b.w, h: b.h, stroke, fill: pal ? pal.fill : undefined, fill_style: pal ? 'solid' : undefined, g, rough: 0.6 }, z++);
  const tm = measureText(entity.title, ENTITY_TITLE_FS);
  const title = makeElement({ type: 'text', x: b.x + (b.w - tm.w) / 2, y: b.y + 10, text: entity.title, fs: ENTITY_TITLE_FS, stroke, g }, z++);
  const out = [box, title];
  if (lines.length) {
    const ruleY = b.y + tm.h + 18;
    out.push(makeElement({ type: 'line', points: [[b.x, ruleY], [b.x + b.w, ruleY]], stroke, sw: 1.5, rough: 0.4, g }, z++));
    out.push(makeElement({ type: 'text', x: b.x + 14, y: ruleY + 9, text: lines.join('\n'), fs: ENTITY_FS, ff: 'code', stroke, g }, z++));
  }
  return out;
}

// ---------------------------------------------------------------- order and geometry

/**
 * The order people watch it drawn in (z order is already fixed, so this only changes
 * timing): nodes along the flow, each group's frame just before its first node, and each
 * edge (then its label) as soon as both its ends are on the board.
 */
function readingOrder(all, nodes, edgeEls, groups, groupEls, placed, rankdir, parts = {}) {
  const byId = new Map(all.map((e) => [e.id, e]));
  const groupOf = {};
  for (const grp of groups) for (const nid of grp.nodes || []) groupOf[nid] = grp.id;
  const key = (n) => {
    const e = placed[n.id];
    const cx = e.x + e.w / 2;
    const cy = e.y + e.h / 2;
    if (rankdir === 'LR') return [cx, cy];
    if (rankdir === 'RL') return [-cx, cy];
    if (rankdir === 'BT') return [-cy, cx];
    return [cy, cx];
  };
  const order = nodes.slice().sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka[0] - kb[0] || ka[1] - kb[1];
  });
  const out = [];
  const done = new Set();
  const emit = (id) => {
    if (id && !done.has(id) && byId.has(id)) {
      done.add(id);
      out.push(byId.get(id));
    }
  };
  const drawn = new Set();
  for (const n of order) {
    if (groupOf[n.id]) for (const id of groupEls[groupOf[n.id]] || []) emit(id);
    emit(placed[n.id].id);
    for (const pid of parts[placed[n.id].id] || []) emit(pid);
    drawn.add(n.id);
    for (const e of edgeEls) {
      if (done.has(e.id) || !drawn.has(e.from) || !drawn.has(e.to)) continue;
      emit(e.id);
      emit(e.label_id);
    }
  }
  for (const e of all) emit(e.id); // anything left (empty groups)
  return out;
}

/** The point on a shape's outline in the direction of `toward`, pulled out by `gap`. */
export function edgeOf(el, toward, gap = 0) {
  const cx = el.x + el.w / 2;
  const cy = el.y + el.h / 2;
  let vx = toward[0] - cx;
  let vy = toward[1] - cy;
  const len = Math.hypot(vx, vy) || 1;
  vx /= len;
  vy /= len;
  const rx = el.w / 2;
  const ry = el.h / 2;
  let t;
  if (el.type === 'ellipse') t = 1 / Math.sqrt((vx * vx) / (rx * rx) + (vy * vy) / (ry * ry));
  else if (el.type === 'diamond') t = 1 / (Math.abs(vx) / rx + Math.abs(vy) / ry);
  else t = Math.min(Math.abs(vx) > 1e-9 ? rx / Math.abs(vx) : Infinity, Math.abs(vy) > 1e-9 ? ry / Math.abs(vy) : Infinity);
  t += gap;
  return [cx + vx * t, cy + vy * t];
}

export function loopPoints(el) {
  const x = el.x + el.w;
  const y = el.y + el.h / 2;
  return [
    [x + 4, y - 14],
    [x + 44, y - 30],
    [x + 44, y + 30],
    [x + 6, y + 14],
  ];
}

/** An arrow between two shapes (or a shape and a point {x, y}), straight, outline to outline. */
export function connect(a, b) {
  const ca = [a.x + (a.w || 0) / 2, a.y + (a.h || 0) / 2];
  const cb = [b.x + (b.w || 0) / 2, b.y + (b.h || 0) / 2];
  const p1 = a.w ? edgeOf(a, cb, 4) : ca;
  const p2 = b.w ? edgeOf(b, ca, 6) : cb;
  return [p1, p2];
}
