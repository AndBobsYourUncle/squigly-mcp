// Explicit arrow attachment, the same as the Squigly page: an arrow's
// `sb` (start) and `eb` (end) name the shape that end is bound to, { id, p? }. With
// p = [fx, fy] the end is pinned to that point of the shape (as a fraction of its size);
// without it the end floats round the outline, aimed along the arrow. Keep in step with the
// page's settleArrow / boundEnd / outlineToward.

import { bounds } from './shapes.js';

export { cleanBind } from './shapes.js';

const BOXY = new Set(['rect', 'ellipse', 'diamond']);

function centerOf(e) {
  const b = bounds(e);
  return [b.x + b.w / 2, b.y + b.h / 2];
}

function anchorPt(e, p) {
  const b = bounds(e);
  return [b.x + b.w * p[0], b.y + b.h * p[1]];
}

/** The point on e's outline in the direction of (tx, ty) from its centre, pushed out by gap. */
export function outlineToward(e, tx, ty, gap) {
  const b = bounds(e);
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  let vx = tx - cx;
  let vy = ty - cy;
  const len = Math.hypot(vx, vy) || 1;
  const rx = Math.max(b.w / 2, 1);
  const ry = Math.max(b.h / 2, 1);
  vx /= len;
  vy /= len;
  let t;
  if (e.type === 'ellipse') t = 1 / Math.sqrt((vx * vx) / (rx * rx) + (vy * vy) / (ry * ry));
  else if (e.type === 'diamond') t = 1 / (Math.abs(vx) / rx + Math.abs(vy) / ry);
  else t = Math.min(Math.abs(vx) > 1e-9 ? rx / Math.abs(vx) : Infinity, Math.abs(vy) > 1e-9 ? ry / Math.abs(vy) : Infinity);
  return [cx + vx * (t + gap), cy + vy * (t + gap)];
}

function boundEnd(bd, B, toward, gap) {
  if (bd.p) {
    const a = anchorPt(B, bd.p);
    const c = centerOf(B);
    const vx = a[0] - c[0];
    const vy = a[1] - c[1];
    const l = Math.hypot(vx, vy) || 1;
    return [a[0] + (vx / l) * gap, a[1] + (vy / l) * gap];
  }
  return outlineToward(B, toward[0], toward[1], gap);
}

/**
 * Absolute points for a bound arrow, with its bound ends where the bindings say, given the
 * shapes as they are (or will be: `get` may return an override). Bends in the middle stay.
 * Returns null when no binding points at a shape that exists.
 */
export function settledPoints(arrow, get) {
  const pts = arrow.points.map((q) => [arrow.x + q[0], arrow.y + q[1]]);
  const n = pts.length;
  if (n < 2) return null;
  const B0 = arrow.sb && get(arrow.sb.id);
  const B1 = arrow.eb && get(arrow.eb.id);
  if (!B0 && !B1) return null;
  const aim = (bd, B) => (bd.p ? anchorPt(B, bd.p) : centerOf(B));
  if (B0) pts[0] = boundEnd(arrow.sb, B0, n > 2 ? pts[1] : B1 ? aim(arrow.eb, B1) : pts[n - 1], 4);
  if (B1) pts[n - 1] = boundEnd(arrow.eb, B1, n > 2 ? pts[n - 2] : B0 ? aim(arrow.sb, B0) : pts[0], 6);
  return pts;
}

/**
 * Binds freshly drawn arrows to the shapes they join, so the page keeps them attached however
 * the shapes are moved later (by anyone). `links` are { id, from|from_id, to|to_id }.
 */
export function bindArrows(items, links, get) {
  const byId = new Map(items.filter((e) => e && e.id).map((e) => [e.id, e]));
  const isBox = (id) => {
    const e = byId.get(id) || get(id);
    return !!e && BOXY.has(e.type);
  };
  for (const l of links) {
    const a = byId.get(l.id);
    if (!a || a.type !== 'arrow') continue;
    const from = l.from_id ?? l.from;
    const to = l.to_id ?? l.to;
    if (from && isBox(from)) a.sb = { id: from };
    if (to && isBox(to) && to !== from) a.eb = { id: to };
    if ((a.sb || a.eb) && straight(a.points)) a.points = [a.points[0], a.points[a.points.length - 1]];
  }
  return items;
}

/** A route with no real bends (layouts add midpoints), which then can swing freely as a straight arrow. */
function straight(pts) {
  if (pts.length < 3) return false;
  const [x0, y0] = pts[0];
  const [x1, y1] = pts[pts.length - 1];
  const len = Math.hypot(x1 - x0, y1 - y0) || 1;
  return pts.every(([x, y]) => Math.abs((x - x0) * (y1 - y0) - (y - y0) * (x1 - x0)) / len < 1.5);
}
