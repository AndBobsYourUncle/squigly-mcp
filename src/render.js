// The board as an SVG (and PNG), for Claude to look at and for exports. Clean strokes
// rather than Squigly's rough ones: this is for reading the board, not a pixel copy of it.
// Claude's view can tag every shape with its id, so it can refer to what it sees.

import { Resvg } from '@resvg/resvg-js';
import { absPoints } from './geom.js';
import { bounds, boundsOf, isClosed } from './shapes.js';

const FONT = {
  hand: "'Kalam', 'Comic Sans MS', 'Chalkboard SE', cursive",
  normal: "'Helvetica Neue', Helvetica, Arial, sans-serif",
  code: "Menlo, 'SF Mono', Consolas, monospace",
};
const LH = 1.25;

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const n2 = (n) => Math.round(n * 10) / 10;

function dash(e) {
  const w = e.sw || 2;
  if (e.ss === 'dashed') return ` stroke-dasharray="${n2(w * 4)} ${n2(w * 3)}"`;
  if (e.ss === 'dotted') return ` stroke-dasharray="${n2(w)} ${n2(w * 2.5)}"`;
  return '';
}

function fillAttr(e) {
  if (!e.fill || e.fill === 'transparent') return 'fill="none"';
  // hachure and cross-hatch read as a lighter fill
  return e.fillStyle === 'solid' ? `fill="${e.fill}"` : `fill="${e.fill}" fill-opacity="0.55"`;
}

/** Wraps text to a width the way the page does, by estimated character widths. */
function wrap(text, fs, maxW) {
  const per = fs * 0.55;
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      const next = line + word;
      if (line && next.trimEnd().length * per > maxW) {
        out.push(line.trimEnd());
        line = word.trimStart();
      } else line = next;
    }
    out.push(line.trimEnd());
  }
  return out;
}

function textBlock(lines, x, y, fs, font, color, anchor = 'start') {
  const tsp = lines.map((l, i) => `<tspan x="${n2(x)}" dy="${i ? n2(fs * LH) : 0}">${esc(l) || ' '}</tspan>`).join('');
  return `<text x="${n2(x)}" y="${n2(y)}" font-size="${fs}" font-family="${FONT[font] || FONT.hand}" fill="${color}" text-anchor="${anchor}" dominant-baseline="hanging">${tsp}</text>`;
}

function shapeSvg(e, ink) {
  const stroke = ink(e.stroke || '#1e1e1e');
  const op = e.opacity !== undefined && e.opacity < 100 ? ` opacity="${e.opacity / 100}"` : '';
  const sw = e.sw || 2;
  const common = `stroke="${stroke}" stroke-width="${sw}"${dash(e)} stroke-linejoin="round" stroke-linecap="round"`;
  let s = '';
  if (e.type === 'rect') s = `<rect x="${n2(e.x)}" y="${n2(e.y)}" width="${n2(e.w)}" height="${n2(e.h)}" rx="${Math.min(8, e.w / 6, e.h / 6)}" ${fillAttr(e)} ${common}/>`;
  else if (e.type === 'ellipse') s = `<ellipse cx="${n2(e.x + e.w / 2)}" cy="${n2(e.y + e.h / 2)}" rx="${n2(e.w / 2)}" ry="${n2(e.h / 2)}" ${fillAttr(e)} ${common}/>`;
  else if (e.type === 'diamond') {
    const cx = e.x + e.w / 2;
    const cy = e.y + e.h / 2;
    s = `<polygon points="${n2(cx)},${n2(e.y)} ${n2(e.x + e.w)},${n2(cy)} ${n2(cx)},${n2(e.y + e.h)} ${n2(e.x)},${n2(cy)}" ${fillAttr(e)} ${common}/>`;
  } else if (e.type === 'line' || e.type === 'arrow' || e.type === 'draw') {
    const pts = absPoints(e);
    if (pts.length === 1) pts.push([pts[0][0] + 0.5, pts[0][1] + 0.5]);
    s = isClosed(e)
      ? `<polygon points="${pts.slice(0, -1).map((p) => `${n2(p[0])},${n2(p[1])}`).join(' ')}" ${fillAttr(e)} ${common}/>`
      : `<polyline points="${pts.map((p) => `${n2(p[0])},${n2(p[1])}`).join(' ')}" fill="none" ${common}/>`;
    if (e.type === 'arrow' && pts.length > 1) {
      const a = pts[pts.length - 2];
      const z = pts[pts.length - 1];
      const ang = Math.atan2(z[1] - a[1], z[0] - a[0]);
      const len = Math.min(Math.hypot(z[0] - a[0], z[1] - a[1]) * 0.45, Math.max(12, sw * 5) + 4);
      const wing = (k) => [z[0] + Math.cos(ang + Math.PI + k * 0.4) * len, z[1] + Math.sin(ang + Math.PI + k * 0.4) * len];
      const l = wing(-1);
      const r = wing(1);
      s += `<polyline points="${n2(l[0])},${n2(l[1])} ${n2(z[0])},${n2(z[1])} ${n2(r[0])},${n2(r[1])}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
  } else if (e.type === 'text') {
    s = textBlock(String(e.text || '').split('\n'), e.x, e.y, e.fs || 20, e.ff, stroke);
  }
  if (e.label && (e.type === 'rect' || e.type === 'ellipse' || e.type === 'diamond')) {
    const k = e.type === 'diamond' ? 0.5 : e.type === 'ellipse' ? 0.7 : 0.9;
    const fs = e.fs || 20;
    const lines = wrap(e.label, fs, Math.max(20, e.w * k - 16));
    const y = e.y + e.h / 2 - (lines.length * fs * LH) / 2 + fs * 0.1;
    s += textBlock(lines, e.x + e.w / 2, y, fs, e.ff, stroke, 'middle');
  }
  return op ? `<g${op}>${s}</g>` : s;
}

/**
 * @param {object[]} elements
 * @param {{ region?: {x:number,y:number,w:number,h:number}, tags?: boolean, theme?: 'light'|'dark', pad?: number, fonts?: boolean }} [opts]
 * @returns {{ svg: string, width: number, height: number, box: {x:number,y:number,w:number,h:number} } | null}
 */
export function toSvg(elements, opts = {}) {
  const list = elements.slice().sort((a, b) => (a.z || 0) - (b.z || 0));
  const all = boundsOf(list);
  if (!all && !opts.region) return null;
  const pad = opts.pad ?? 40;
  const r = opts.region || all;
  const box = { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
  const dark = opts.theme === 'dark';
  const bg = dark ? '#121212' : '#ffffff';
  // Squigly shows near-black ink as near-white in dark mode; mirror that.
  const ink = (c) => (dark && /^#(1e1e1e|000000|000)$/i.test(c) ? '#e9ecef' : c);
  const body = list.map((e) => shapeSvg(e, ink)).join('\n');
  let tags = '';
  if (opts.tags) {
    // Only what Claude would refer to (opts.tags can be a Set of ids), tagged just outside
    // each shape so the tag never covers its text.
    const only = opts.tags instanceof Set ? opts.tags : null;
    tags = list
      .filter((e) => !only || only.has(e.id))
      .map((e) => {
        const b = bounds(e);
        let x = b.x;
        let y = b.y - 15;
        if (e.type === 'arrow' || e.type === 'line') {
          const pts = absPoints(e);
          const m = pts[Math.floor((pts.length - 1) / 2)];
          const m2 = pts[Math.min(pts.length - 1, Math.floor((pts.length - 1) / 2) + 1)];
          x = (m[0] + m2[0]) / 2 + 4;
          y = (m[1] + m2[1]) / 2 + 4;
        }
        const label = e.id;
        const w = label.length * 5.5 + 6;
        return `<g opacity="0.8"><rect x="${n2(x)}" y="${n2(y)}" width="${n2(w)}" height="12" rx="3" fill="#7048e8"/><text x="${n2(x + 3)}" y="${n2(y + 9)}" font-size="9" font-family="Menlo, monospace" fill="#fff">${esc(label)}</text></g>`;
      })
      .join('\n');
  }
  const fonts = opts.fonts ? `<style>@import url('https://fonts.googleapis.com/css2?family=Kalam:wght@400&amp;display=swap');</style>` : '';
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${n2(box.x)} ${n2(box.y)} ${n2(box.w)} ${n2(box.h)}" width="${Math.round(box.w)}" height="${Math.round(box.h)}">` +
    fonts +
    `<rect x="${n2(box.x)}" y="${n2(box.y)}" width="${n2(box.w)}" height="${n2(box.h)}" fill="${bg}"/>\n${body}\n${tags}</svg>`;
  return { svg, width: box.w, height: box.h, box };
}

/** SVG -> PNG bytes, scaled so the longer side is at most maxPx (and never upscaled past 2x). */
export function toPng(svgResult, maxPx = 1600) {
  const scale = Math.min(2, maxPx / Math.max(svgResult.width, svgResult.height));
  const r = new Resvg(svgResult.svg, {
    fitTo: { mode: 'zoom', value: scale },
    font: { loadSystemFonts: true, defaultFontFamily: 'Helvetica' },
    background: 'white',
  });
  return r.render().asPng();
}
