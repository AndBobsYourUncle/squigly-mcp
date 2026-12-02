// Small geometry helpers over Squigly elements (board coordinates, x right, y down).

import { bounds } from './shapes.js';

export const BOXY = new Set(['rect', 'ellipse', 'diamond']);
export const LINEY = new Set(['line', 'arrow', 'draw']);

export function center(b) {
  return { x: b.x + b.w / 2, y: b.y + b.h / 2 };
}

export function absPoints(e) {
  return (e.points || []).map((p) => [e.x + p[0], e.y + p[1]]);
}

/** 0 inside the box, else the distance to its edge. */
export function distToBox(p, b) {
  const dx = Math.max(b.x - p.x, 0, p.x - (b.x + b.w));
  const dy = Math.max(b.y - p.y, 0, p.y - (b.y + b.h));
  return Math.hypot(dx, dy);
}

/** Distance from a point to a shape's outline region: 0 inside it, else how far outside. */
export function distToShape(p, e) {
  const b = bounds(e);
  if (e.type === 'ellipse') {
    const c = center(b);
    const rx = Math.max(b.w / 2, 1);
    const ry = Math.max(b.h / 2, 1);
    const d = Math.hypot((p.x - c.x) / rx, (p.y - c.y) / ry);
    if (d <= 1) return 0;
    return (d - 1) * Math.min(rx, ry);
  }
  if (e.type === 'diamond') {
    const c = center(b);
    const d = Math.abs(p.x - c.x) / Math.max(b.w / 2, 1) + Math.abs(p.y - c.y) / Math.max(b.h / 2, 1);
    if (d <= 1) return 0;
    return (d - 1) * Math.min(b.w, b.h) * 0.5;
  }
  return distToBox(p, b);
}

export function insideBox(p, b, pad = 0) {
  return p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad;
}

/** Does box a contain box b (with a little slack)? */
export function containsBox(a, b, slack = 4) {
  return b.x >= a.x - slack && b.y >= a.y - slack && b.x + b.w <= a.x + a.w + slack && b.y + b.h <= a.y + a.h + slack;
}

export function overlaps(a, b, gap = 0) {
  return !(a.x + a.w + gap <= b.x || b.x + b.w + gap <= a.x || a.y + a.h + gap <= b.y || b.y + b.h + gap <= a.y);
}

export function segDist(p, a, b) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const l = dx * dx + dy * dy;
  let t = l ? ((p.x - a[0]) * dx + (p.y - a[1]) * dy) / l : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - a[0] - t * dx, p.y - a[1] - t * dy);
}

export function polyDist(p, pts) {
  if (pts.length === 1) return Math.hypot(p.x - pts[0][0], p.y - pts[0][1]);
  let m = Infinity;
  for (let i = 0; i < pts.length - 1; i++) m = Math.min(m, segDist(p, pts[i], pts[i + 1]));
  return m;
}

/** The point halfway along a polyline. */
export function midpoint(pts) {
  let total = 0;
  const seg = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    seg.push(l);
    total += l;
  }
  let half = total / 2;
  for (let i = 0; i < seg.length; i++) {
    if (half <= seg[i] || i === seg.length - 1) {
      const t = seg[i] ? half / seg[i] : 0;
      return { x: pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t, y: pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t, dir: [pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]] };
    }
    half -= seg[i];
  }
  return { x: pts[0][0], y: pts[0][1], dir: [1, 0] };
}

/**
 * A free spot for a w x h box, as near `prefer` (its top-left) as it can be, clear of every
 * box in `obstacles` by `gap`. Searches outward in rings.
 */
export function findSpot(w, h, prefer, obstacles, gap = 24) {
  const fits = (x, y) => !obstacles.some((o) => overlaps({ x, y, w, h }, o, gap));
  if (fits(prefer.x, prefer.y)) return { x: prefer.x, y: prefer.y };
  const step = 40;
  for (let ring = 1; ring < 80; ring++) {
    const r = ring * step;
    const cands = [];
    for (let k = -ring; k <= ring; k++) {
      cands.push([k * step, -r], [k * step, r], [-r, k * step], [r, k * step]);
    }
    cands.sort((a, b) => Math.hypot(a[0], a[1]) - Math.hypot(b[0], b[1]));
    for (const [ox, oy] of cands) if (fits(prefer.x + ox, prefer.y + oy)) return { x: prefer.x + ox, y: prefer.y + oy };
  }
  return { x: prefer.x, y: prefer.y };
}
