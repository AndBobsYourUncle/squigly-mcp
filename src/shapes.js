// Squigly's element format, as the page's newEl()/sanitize() build and accept it.
//
//   every element  id, type, x, y, z, seed, stroke, opacity (0-100), g? (group id)
//   rect/ellipse/diamond  w, h, sw, ss, rough, fill, fillStyle, label?, fs?, ff?
//   line/arrow/draw  points [[dx,dy],...] relative to x,y (no w/h), sw, ss, rough (not draw)
//   closed line  a line whose last point is its first (4+ points): may carry fill, fillStyle
//   text  text, fs, ff (the page measures w/h itself)
//
// sw 0.5-40, ss solid|dashed|dotted, rough 0-3, fillStyle hachure|cross|solid,
// ff hand|normal|code, fs 4-400. Colors are #hex or 'transparent'.

import { webcrypto } from 'node:crypto';
import { randId } from './crypto.js';

export const TYPES = ['rect', 'ellipse', 'diamond', 'line', 'arrow', 'draw', 'text'];
const BOXY = { rect: 1, ellipse: 1, diamond: 1 };
const LINEY = { line: 1, arrow: 1, draw: 1 };

/** The page's own swatches: stroke, and the light fill that goes with it. */
export const PALETTE = {
  black: { stroke: '#1e1e1e', fill: '#e9ecef' },
  red: { stroke: '#e03131', fill: '#ffc9c9' },
  green: { stroke: '#2f9e44', fill: '#b2f2bb' },
  blue: { stroke: '#1971c2', fill: '#a5d8ff' },
  orange: { stroke: '#f08c00', fill: '#ffec99' },
  purple: { stroke: '#9c36b5', fill: '#eebefa' },
};
export const COLOR_NAMES = Object.keys(PALETTE);

const HEX_RE = /^(#[0-9a-fA-F]{3,8}|transparent)$/;

export function newId() {
  return randId(12);
}

function seed() {
  return (webcrypto.getRandomValues(new Uint32Array(1))[0] % 2147483646) + 1;
}

function colorOf(v, fallback) {
  if (typeof v !== 'string') return fallback;
  if (PALETTE[v]) return PALETTE[v].stroke;
  return HEX_RE.test(v) ? v : fallback;
}

function fillOf(v, fallback) {
  if (typeof v !== 'string') return fallback;
  if (PALETTE[v]) return PALETTE[v].fill;
  return HEX_RE.test(v) ? v : fallback;
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const num = (v, d) => (typeof v === 'number' && isFinite(v) ? v : d);
const r2 = (n) => Math.round(n * 100) / 100;
const r1 = (n) => Math.round(n * 10) / 10;

/**
 * A friendly shape spec -> a Squigly element. Accepts names from the palette for stroke and
 * fill, and points in absolute board coordinates (`points`), which it makes relative.
 */
export function makeElement(spec, z) {
  const type = spec.type;
  if (!TYPES.includes(type)) throw new Error('Unknown shape type ' + type);
  const e = {
    id: spec.id && /^[a-z0-9_]{1,24}$/.test(spec.id) ? spec.id : newId(),
    type,
    x: 0,
    y: 0,
    z: num(spec.z, z),
    seed: Number.isInteger(spec.seed) && spec.seed > 0 ? spec.seed : seed(),
    stroke: colorOf(spec.stroke ?? spec.color, '#1e1e1e'),
    opacity: clamp(num(spec.opacity, 100), 0, 100),
  };
  if (typeof spec.g === 'string' && /^[a-z0-9]{1,24}$/.test(spec.g)) e.g = spec.g;

  if (type === 'text') {
    e.x = r2(num(spec.x, 0));
    e.y = r2(num(spec.y, 0));
    e.text = String(spec.text ?? spec.label ?? '').slice(0, 20000);
    if (!e.text.trim()) throw new Error('A text shape needs text');
    e.fs = clamp(num(spec.fs ?? spec.font_size, 20), 4, 400);
    e.ff = ['hand', 'normal', 'code'].includes(spec.ff ?? spec.font) ? (spec.ff ?? spec.font) : 'hand';
    const m = measureText(e.text, e.fs);
    e.w = m.w;
    e.h = m.h;
    return e;
  }

  e.sw = clamp(num(spec.sw ?? spec.stroke_width, 2), 0.5, 40);
  e.ss = ['solid', 'dashed', 'dotted'].includes(spec.ss ?? spec.stroke_style) ? (spec.ss ?? spec.stroke_style) : 'solid';
  if (type !== 'draw') e.rough = clamp(num(spec.rough ?? spec.roughness, 1), 0, 3);

  if (BOXY[type]) {
    e.x = r2(num(spec.x, 0));
    e.y = r2(num(spec.y, 0));
    e.w = r2(Math.max(1, num(spec.w ?? spec.width, 160)));
    e.h = r2(Math.max(1, num(spec.h ?? spec.height, 80)));
    e.fill = fillOf(spec.fill, 'transparent');
    e.fillStyle = ['hachure', 'cross', 'solid'].includes(spec.fillStyle ?? spec.fill_style) ? (spec.fillStyle ?? spec.fill_style) : 'hachure';
    const label = spec.label ?? spec.text;
    if (typeof label === 'string' && label.trim()) {
      e.label = label.slice(0, 2000);
      e.fs = clamp(num(spec.fs ?? spec.font_size, 20), 4, 400);
      e.ff = ['hand', 'normal', 'code'].includes(spec.ff ?? spec.font) ? (spec.ff ?? spec.font) : 'hand';
    }
    return e;
  }

  // line, arrow, draw: points are absolute in the spec, relative to (x, y) on the wire.
  let pts = Array.isArray(spec.points) ? spec.points.filter((p) => Array.isArray(p) && isFinite(p[0]) && isFinite(p[1])) : [];
  if (!pts.length && spec.from && spec.to) pts = [spec.from, spec.to];
  if (pts.length < (type === 'draw' ? 1 : 2)) throw new Error(`A ${type} needs at least ${type === 'draw' ? 1 : 2} points`);
  // closed: true joins the last point back to the first, making a shape that can be filled.
  const wantClosed = type === 'line' && (spec.closed === true || (spec.fill && spec.fill !== 'transparent' && pts.length >= 3));
  if (wantClosed) {
    if (pts.length > 63) pts = simplify(pts, 63);
    const a = pts[0];
    const z = pts[pts.length - 1];
    if (Math.abs(a[0] - z[0]) >= 0.5 || Math.abs(a[1] - z[1]) >= 0.5) pts = [...pts, [a[0], a[1]]];
    if (pts.length < 4) throw new Error('A closed shape needs at least 3 corners');
  }
  if (pts.length > 64) pts = simplify(pts, 64);
  const ox = pts[0][0];
  const oy = pts[0][1];
  e.x = r2(ox);
  e.y = r2(oy);
  e.points = pts.map((p) => [r1(p[0] - ox), r1(p[1] - oy)]);
  if (isClosed(e) && spec.fill != null) {
    e.fill = fillOf(spec.fill, 'transparent');
    e.fillStyle = ['hachure', 'cross', 'solid'].includes(spec.fillStyle ?? spec.fill_style) ? (spec.fillStyle ?? spec.fill_style) : 'hachure';
  }
  if (type === 'arrow') {
    // Which shape each end is bound to (see bind.js); the page keeps bound ends attached.
    const sb = cleanBind(spec.sb);
    const eb = cleanBind(spec.eb);
    if (sb) e.sb = sb;
    if (eb) e.eb = eb;
  }
  return e;
}

/** A line whose last point lands on its first: a shape that can be filled (as the page sees it). */
export function isClosed(e) {
  const p = e.points;
  return e.type === 'line' && Array.isArray(p) && p.length >= 4 && Math.abs(p[0][0] - p[p.length - 1][0]) < 0.5 && Math.abs(p[0][1] - p[p.length - 1][1]) < 0.5;
}

/** A valid binding from untrusted input, or undefined. */
export function cleanBind(v) {
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(v.id)) return undefined;
  const o = { id: v.id };
  if (Array.isArray(v.p) && v.p.length === 2 && isFinite(v.p[0]) && isFinite(v.p[1])) {
    o.p = [Math.min(1, Math.max(0, +v.p[0])), Math.min(1, Math.max(0, +v.p[1]))];
  }
  return o;
}


/** Keeps every nth point (and the last) so a line fits the 64-point wire limit. */
function simplify(pts, max) {
  const step = (pts.length - 1) / (max - 1);
  const out = [];
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
  return out;
}

/** Rough size of text in the page's hand font (Kalam averages ~0.55 em per character). */
export function measureText(text, fs, perChar = 0.55) {
  const lines = String(text).split('\n');
  const w = Math.max(...lines.map((l) => Array.from(l).length)) * fs * perChar;
  return { w: Math.ceil(w) || 1, h: Math.ceil(lines.length * fs * 1.25) };
}

/**
 * A box big enough for its label, as the page wraps it: rects use most of their width,
 * ellipses and diamonds only their inner box, so they get extra room.
 */
export function sizeForLabel(label, shape = 'rect', fs = 20, minW = 120, maxW = 260) {
  const k = shape === 'diamond' ? 0.5 : shape === 'ellipse' ? 0.7 : 0.9;
  const text = String(label || '');
  const longest = Math.max(1, ...text.split('\n').map((l) => Array.from(l).length));
  const want = longest * fs * 0.55;
  const innerMax = maxW * k - 16;
  const innerW = Math.min(want, innerMax);
  let lines = 0;
  for (const para of text.split('\n')) lines += Math.max(1, Math.ceil((Array.from(para).length * fs * 0.55) / Math.max(innerW, 1)));
  const w = clamp((innerW + 24) / k, minW, maxW / 1);
  const h = Math.max(shape === 'rect' ? 60 : 80, (lines * fs * 1.25 + 24) / k);
  return { w: Math.round(w), h: Math.round(h) };
}

/** Bounding box of an element in board coordinates. */
export function bounds(e) {
  if (LINEY[e.type] && Array.isArray(e.points)) {
    const xs = e.points.map((p) => e.x + p[0]);
    const ys = e.points.map((p) => e.y + p[1]);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  if (e.type === 'text' && !(e.w > 0)) {
    const m = measureText(e.text || '', e.fs || 20);
    return { x: e.x, y: e.y, w: m.w, h: m.h };
  }
  return { x: e.x || 0, y: e.y || 0, w: e.w || 0, h: e.h || 0 };
}

export function boundsOf(list) {
  if (!list.length) return null;
  let x1 = Infinity;
  let y1 = Infinity;
  let x2 = -Infinity;
  let y2 = -Infinity;
  for (const e of list) {
    const b = bounds(e);
    x1 = Math.min(x1, b.x);
    y1 = Math.min(y1, b.y);
    x2 = Math.max(x2, b.x + b.w);
    y2 = Math.max(y2, b.y + b.h);
  }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

/** A compact description of an element for Claude to read (absolute points). */
export function describe(e) {
  const out = { id: e.id, type: e.type };
  const b = bounds(e);
  if (LINEY[e.type]) out.points = (e.points || []).map((p) => [r1(e.x + p[0]), r1(e.y + p[1])]);
  if (isClosed(e)) out.closed = true;
  else Object.assign(out, { x: r1(b.x), y: r1(b.y), w: r1(b.w), h: r1(b.h) });
  if (e.label) out.label = e.label;
  if (e.text) out.text = e.text;
  if (e.stroke && e.stroke !== '#1e1e1e') out.stroke = e.stroke;
  if (e.fill && e.fill !== 'transparent') out.fill = e.fill;
  if (e.ss && e.ss !== 'solid') out.stroke_style = e.ss;
  if (e.g) out.group = e.g;
  if (e.sb) out.start_bound_to = e.sb.p ? { ...e.sb } : e.sb.id;
  if (e.eb) out.end_bound_to = e.eb.p ? { ...e.eb } : e.eb.id;
  return out;
}
