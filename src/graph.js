// Reads a board's structure back out of its shapes, whoever drew them: boxes (with the
// text written in them), frames that hold other boxes, arrows and lines and what each end
// is attached to, the text labelling an arrow, free-standing notes and freehand sketches.
// This is how Claude "sees" a board as a diagram, and how it can build on boxes and arrows
// the user drew, or on its own drawing after the user moved, relabelled or restyled it.

import { BOXY, absPoints, center, containsBox, distToShape, midpoint, polyDist } from './geom.js';
import { bounds, isClosed } from './shapes.js';

const ATTACH_PX = 28; // an arrow end this close to a shape is attached to it
const LABEL_PX = 40; // free text this close to an arrow's line labels it

const r0 = (n) => Math.round(n);

/**
 * @param {object[]} elements  the board's elements (plain, decrypted)
 * @param {{ links?: Map<string, {from?: string, to?: string}>, ignore?: Set<string> }} [opts]
 *   links: connections recorded when Claude drew an arrow, used when an end has come
 *   loose (the box was moved while nobody was there to follow it). ignore: ids to skip
 *   (Claude's own temporary highlights).
 */
export function inferGraph(elements, opts = {}) {
  const ignore = opts.ignore || new Set();
  const links = opts.links || new Map();
  const els = elements.filter((e) => !ignore.has(e.id));
  const boxes = els.filter((e) => BOXY.has(e.type));
  const texts = els.filter((e) => e.type === 'text');
  const lines = els.filter((e) => (e.type === 'line' && !isClosed(e)) || e.type === 'arrow');
  // A closed line is a drawn shape (a triangle, a roof), read like a sketch: not a connector.
  const draws = els.filter((e) => e.type === 'draw' || isClosed(e));
  const bb = new Map(els.map((e) => [e.id, bounds(e)]));
  const area = (e) => bb.get(e.id).w * bb.get(e.id).h;

  // Frames: boxes that wholly hold other boxes. Each box's frame is the smallest one around it.
  const holds = new Map();
  for (const a of boxes)
    for (const b of boxes) if (a !== b && area(a) > area(b) && containsBox(bb.get(a.id), bb.get(b.id))) {
      if (!holds.has(a.id)) holds.set(a.id, []);
      holds.get(a.id).push(b.id);
    }
  // A box with no text of its own that wholly holds an arrow is a frame as well (a sequence
  // diagram's loop/alt block, a box drawn around a flow), even with no boxes inside.
  for (const a of boxes) {
    if (holds.has(a.id) || a.label) continue;
    const ab = bb.get(a.id);
    if (lines.some((l) => l.type === 'arrow' && containsBox(ab, bb.get(l.id)))) holds.set(a.id, []);
  }
  const frameOf = new Map();
  for (const b of boxes) {
    let best = null;
    for (const [fid, kids] of holds) if (kids.includes(b.id) && (!best || area(byId(els, fid)) < area(byId(els, best)))) best = fid;
    if (best) frameOf.set(b.id, best);
  }

  // Text written inside a box belongs to it (the smallest box around its middle).
  const textIn = new Map();
  const freeTexts = [];
  for (const t of texts) {
    const c = center(bb.get(t.id));
    let host = null;
    for (const b of boxes) if (distToShape(c, b) === 0 && (!host || area(b) < area(host))) host = b;
    // Text loose inside a frame is the frame's caption only in its top-left corner; elsewhere
    // it's free text (an arrow's label, or a note), like text on the open board.
    if (host && holds.has(host.id)) {
      const fb = bb.get(host.id);
      const tb = bb.get(t.id);
      const corner = tb.y <= fb.y + 36 && tb.x <= fb.x + 36;
      if (!corner) host = null;
    }
    if (host) {
      if (!textIn.has(host.id)) textIn.set(host.id, []);
      textIn.get(host.id).push(t);
    } else freeTexts.push(t);
  }

  const labelOf = (b) => {
    const parts = [];
    if (b.label) parts.push(b.label);
    for (const t of (textIn.get(b.id) || []).sort((x, y) => x.y - y.y || x.x - y.x)) parts.push(t.text);
    return parts.join('\n').trim();
  };

  // Which shape is an arrow end attached to? Prefer one it's inside (the smallest), then the nearest.
  const attach = (p) => {
    let inside = null;
    let near = null;
    let nearD = ATTACH_PX;
    for (const b of boxes) {
      const d = distToShape(p, b);
      if (d === 0) {
        // Landing inside a frame but on none of its boxes still means the frame.
        if (!inside || area(b) < area(inside)) inside = b;
      } else if (d < nearD) {
        nearD = d;
        near = b;
      }
    }
    // An end just outside a box but inside the frame around it means the box.
    if (inside && near && holds.has(inside.id) && holds.get(inside.id).includes(near.id)) return near.id;
    return inside ? inside.id : near ? near.id : null;
  };

  // Lifelines: plain lines hanging straight down from a box (sequence diagrams). An arrow
  // end landing on one belongs to that box.
  const lifelines = [];
  for (const l of lines) {
    if (l.type !== 'line') continue;
    const pts = absPoints(l);
    const top = pts[0][1] <= pts[pts.length - 1][1] ? pts[0] : pts[pts.length - 1];
    const bot = top === pts[0] ? pts[pts.length - 1] : pts[0];
    if (Math.abs(top[0] - bot[0]) > 4 || bot[1] - top[1] < 60) continue;
    const owner = attach({ x: top[0], y: top[1] });
    if (owner) lifelines.push({ id: l.id, x: top[0], y1: top[1], y2: bot[1], owner });
  }
  const lifelineIds = new Set(lifelines.map((x) => x.id));
  const onLifeline = (p) => {
    let best = null;
    let bestD = 10;
    for (const ll of lifelines) {
      if (p.y < ll.y1 - 4 || p.y > ll.y2 + 4) continue;
      const d = Math.abs(p.x - ll.x);
      if (d < bestD) {
        bestD = d;
        best = ll.owner;
      }
    }
    return best;
  };

  // A plain line with both ends inside one box is part of that box (an entity's divider).
  const dividers = new Set(
    lines
      .filter((l) => l.type === 'line' && !lifelineIds.has(l.id))
      .filter((l) => {
        const pts = absPoints(l);
        return boxes.some((b) => !holds.has(b.id) && pts.every((p) => distToShape({ x: p[0], y: p[1] }, b) <= 2));
      })
      .map((l) => l.id),
  );
  const edges = lines.filter((l) => !lifelineIds.has(l.id) && !dividers.has(l.id)).map((l) => {
    const pts = absPoints(l);
    const p0 = { x: pts[0][0], y: pts[0][1] };
    const p1 = { x: pts[pts.length - 1][0], y: pts[pts.length - 1][1] };
    // Inside a frame but on a lifeline means the lifeline's box, not the frame.
    const endOf = (p) => {
      const a = attach(p);
      if (a && !holds.has(a)) return a;
      return onLifeline(p) || a;
    };
    let from = endOf(p0);
    let to = endOf(p1);
    const known = links.get(l.id);
    let loose;
    // Bound on the page (an end dropped on a shape): that's what it's attached to, wherever it is drawn.
    const bound = l.type === 'arrow' && (l.sb || l.eb);
    if (bound) {
      const has = (id) => id && byId(els, id) && BOXY.has(byId(els, id).type);
      if (l.sb) from = has(l.sb.id) ? l.sb.id : from;
      if (l.eb) to = has(l.eb.id) ? l.eb.id : to;
    } else if (known) {
      if (!from && known.from && byId(els, known.from)) {
        from = known.from;
        loose = true;
      }
      if (!to && known.to && byId(els, known.to)) {
        to = known.to;
        loose = true;
      }
    }
    return { id: l.id, type: l.type, from, to, pts, loose, bound: !!bound };
  });

  // Free text next to an arrow's line labels it (each text goes to its nearest line).
  const edgeLabel = new Map();
  const notes = [];
  for (const t of freeTexts) {
    const tb = bb.get(t.id);
    // Nearest of its middle and its two ends, so a wide label beside a line still counts.
    const probes = [center(tb), { x: tb.x, y: tb.y + tb.h / 2 }, { x: tb.x + tb.w, y: tb.y + tb.h / 2 }];
    let best = null;
    let bestD = LABEL_PX;
    for (const e of edges) {
      const d = Math.min(...probes.map((c) => polyDist(c, e.pts)));
      if (d < bestD) {
        bestD = d;
        best = e;
      }
    }
    if (best) {
      if (!edgeLabel.has(best.id)) edgeLabel.set(best.id, []);
      edgeLabel.get(best.id).push(t);
    } else notes.push(t);
  }

  const frameTitle = new Map();
  for (const [fid] of holds) {
    const fb = bb.get(fid);
    const cap = notes.find((t) => {
      const tb = bb.get(t.id);
      return tb.x >= fb.x - 4 && tb.y >= fb.y - 40 && tb.y <= fb.y + 40 && tb.x <= fb.x + Math.max(60, fb.w * 0.5);
    });
    if (cap) frameTitle.set(fid, cap);
  }
  const captionIds = new Set(Array.from(frameTitle.values()).map((t) => t.id));

  const name = new Map();
  const nodes = boxes.map((b) => {
    const k = bb.get(b.id);
    const isFrame = holds.has(b.id);
    const label = isFrame ? (frameTitle.get(b.id)?.text || labelOf(b)) : labelOf(b);
    name.set(b.id, label);
    const n = { id: b.id, shape: b.type, label, x: r0(k.x), y: r0(k.y), w: r0(k.w), h: r0(k.h) };
    if (isFrame) n.frame = true;
    if (frameOf.has(b.id)) n.in = frameOf.get(b.id);
    if (b.fill && b.fill !== 'transparent') n.fill = b.fill;
    if (b.stroke && b.stroke !== '#1e1e1e') n.stroke = b.stroke;
    if (b.ss && b.ss !== 'solid') n.style = b.ss;
    if (b.g) n.group = b.g;
    const parts = (textIn.get(b.id) || []).map((t) => t.id);
    if (parts.length) n.text_ids = parts;
    if (isFrame && frameTitle.get(b.id)) n.caption_id = frameTitle.get(b.id).id;
    return n;
  });

  const edgeOut = edges.map((e) => {
    const out = { id: e.id, from: e.from, to: e.to };
    if (e.type === 'line') out.arrow = false;
    const labs = edgeLabel.get(e.id);
    if (labs) {
      out.label = labs.map((t) => t.text).join(' ');
      out.label_ids = labs.map((t) => t.id);
    }
    const el = byId(els, e.id);
    if (el.ss && el.ss !== 'solid') out.style = el.ss;
    if (!e.from || !e.to) {
      const p0 = e.pts[0];
      const p1 = e.pts[e.pts.length - 1];
      if (!e.from) out.from_point = [r0(p0[0]), r0(p0[1])];
      if (!e.to) out.to_point = [r0(p1[0]), r0(p1[1])];
    }
    if (e.loose) out.loose = true;
    return out;
  });

  const noteOut = notes
    .filter((t) => !captionIds.has(t.id))
    .map((t) => {
      const k = bb.get(t.id);
      return { id: t.id, text: t.text, x: r0(k.x), y: r0(k.y) };
    });

  const sketchOut = draws.map((d) => {
    const k = bb.get(d.id);
    // The innermost box it's drawn on (not the frame around that box too).
    const c = center(k);
    const over = boxes.filter((b) => distToShape(c, b) === 0).sort((a, b) => area(a) - area(b)).slice(0, 1);
    const s = { id: d.id, x: r0(k.x), y: r0(k.y), w: r0(k.w), h: r0(k.h), points: (d.points || []).length };
    if (over.length) s.over = over.map((b) => b.id);
    if (d.stroke && d.stroke !== '#1e1e1e') s.stroke = d.stroke;
    if (isClosed(d)) {
      s.closed_shape = true;
      if (d.fill && d.fill !== 'transparent') s.fill = d.fill;
    }
    return s;
  });

  return { nodes, edges: edgeOut, notes: noteOut, sketches: sketchOut, lifelines: lifelines.map((x) => ({ id: x.id, of: x.owner })), names: name };
}

function byId(els, id) {
  return els.find((e) => e.id === id);
}

/** A short, readable account of the graph, naming things by label where they have one. */
export function summarize(g) {
  const nm = (id) => {
    if (!id) return '(nothing)';
    const l = g.names.get(id);
    return l ? `"${oneLine(l)}" [${id}]` : `[${id}]`;
  };
  const out = [];
  const plain = g.nodes.filter((n) => !n.frame);
  const frames = g.nodes.filter((n) => n.frame);
  if (frames.length) {
    out.push('Frames:');
    for (const f of frames) out.push(`- ${nm(f.id)} around ${plain.filter((n) => n.in === f.id).length} boxes at (${f.x},${f.y}) ${f.w}x${f.h}`);
  }
  if (plain.length) {
    out.push('Boxes:');
    for (const n of plain)
      out.push(
        `- ${n.label ? `"${oneLine(n.label)}"` : '(no text)'} [${n.id}] ${n.shape} at (${n.x},${n.y}) ${n.w}x${n.h}` +
          (n.in ? ` in ${nm(n.in)}` : '') +
          (n.fill ? ` fill ${n.fill}` : ''),
      );
  }
  if (g.edges.length) {
    out.push('Arrows and lines:');
    for (const e of g.edges) {
      const a = e.from ? nm(e.from) : `(loose end at ${e.from_point})`;
      const b = e.to ? nm(e.to) : `(loose end at ${e.to_point})`;
      out.push(`- [${e.id}] ${a} ${e.arrow === false ? '---' : '-->'} ${b}` + (e.label ? ` labelled "${oneLine(e.label)}"` : '') + (e.style ? ` (${e.style})` : ''));
    }
  }
  if (g.lifelines && g.lifelines.length) out.push(`Lifelines (sequence diagram): ${g.lifelines.map((l) => nm(l.of)).join(', ')}`);
  if (g.notes.length) {
    out.push('Free text:');
    for (const t of g.notes) out.push(`- [${t.id}] "${oneLine(t.text)}" at (${t.x},${t.y})`);
  }
  if (g.sketches.length) {
    out.push('Sketches and drawn shapes (look at the image to read them):');
    for (const s of g.sketches) out.push(`- [${s.id}] ${s.closed_shape ? `closed shape, ${s.points - 1} corners${s.fill ? ', filled ' + s.fill : ''}, ` : ''}${s.w}x${s.h} at (${s.x},${s.y})` + (s.over ? ` over ${s.over.map(nm).join(', ')}` : ''));
  }
  return out.length ? out.join('\n') : 'The board is empty.';
}

function oneLine(s) {
  const t = String(s).replace(/\s*\n\s*/g, ' / ');
  return t.length > 80 ? t.slice(0, 77) + '...' : t;
}
