// Saving the board (or part of it) to a file: an SVG or PNG picture, a Mermaid flowchart
// read back from the shapes (so a sketch made together can live in a repo's docs and be
// re-drawn later), or the raw elements as JSON.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { inferGraph } from './graph.js';
import { toPng, toSvg } from './render.js';

/** A Mermaid flowchart of the boxes and arrows on the board, frames as subgraphs. */
export function toMermaid(elements, opts = {}) {
  const g = inferGraph(elements, opts);
  const ids = new Map();
  let n = 0;
  const idOf = (id) => {
    if (!ids.has(id)) ids.set(id, 'n' + ++n);
    return ids.get(id);
  };
  const q = (s) => '"' + String(s || ' ').replace(/"/g, '#quot;').replace(/\n/g, '<br/>') + '"';
  const shape = (node) => {
    const t = q(node.label || ' ');
    if (node.shape === 'ellipse') return `((${t}))`;
    if (node.shape === 'diamond') return `{${t}}`;
    return `[${t}]`;
  };
  // Direction: whichever way the arrows mostly run.
  let sx = 0;
  let sy = 0;
  const nodeById = new Map(g.nodes.map((x) => [x.id, x]));
  for (const e of g.edges) {
    const a = nodeById.get(e.from);
    const b = nodeById.get(e.to);
    if (!a || !b) continue;
    sx += b.x + b.w / 2 - (a.x + a.w / 2);
    sy += b.y + b.h / 2 - (a.y + a.h / 2);
  }
  const dir = Math.abs(sx) > Math.abs(sy) ? (sx >= 0 ? 'LR' : 'RL') : sy >= 0 ? 'TB' : 'BT';
  const out = ['flowchart ' + dir];
  const frames = g.nodes.filter((x) => x.frame);
  const inFrame = (fid) => g.nodes.filter((x) => !x.frame && x.in === fid);
  const placed = new Set();
  const nodeLine = (x, pad) => `${pad}${idOf(x.id)}${shape(x)}`;
  for (const f of frames) {
    const kids = inFrame(f.id);
    if (!kids.length) continue;
    out.push(`  subgraph ${idOf(f.id)} [${q(f.label || ' ')}]`);
    for (const k of kids) {
      out.push(nodeLine(k, '    '));
      placed.add(k.id);
    }
    out.push('  end');
  }
  for (const x of g.nodes) if (!x.frame && !placed.has(x.id)) out.push(nodeLine(x, '  '));
  for (const e of g.edges) {
    if (!e.from || !e.to) continue;
    const dashed = e.style === 'dashed' || e.style === 'dotted';
    const link = e.arrow === false ? (dashed ? '-.-' : '---') : dashed ? '-.->' : '-->';
    out.push(`  ${idOf(e.from)} ${link}${e.label ? '|' + q(e.label) + '|' : ''} ${idOf(e.to)}`);
  }
  const loose = g.edges.filter((e) => !e.from || !e.to).length;
  const notes = g.notes.length;
  const sketches = g.sketches.length;
  const left = [loose && `${loose} arrows with a loose end`, notes && `${notes} free text notes`, sketches && `${sketches} freehand sketches`].filter(Boolean);
  if (left.length) out.push(`  %% not included: ${left.join(', ')}`);
  return out.join('\n') + '\n';
}

/**
 * @param {object[]} elements
 * @param {{ format: 'svg'|'png'|'mermaid'|'json', path: string, theme?: 'light'|'dark', links?: Map<string, object> }} opts
 */
export function exportBoard(elements, opts) {
  if (!elements.length) throw new Error('Nothing to export: the board (or the selection) is empty');
  const file = resolve(process.cwd(), opts.path);
  mkdirSync(dirname(file), { recursive: true });
  let bytes;
  if (opts.format === 'svg') bytes = toSvg(elements, { theme: opts.theme, fonts: true, pad: 24 }).svg;
  else if (opts.format === 'png') bytes = toPng(toSvg(elements, { theme: opts.theme, pad: 24 }), 2400);
  else if (opts.format === 'mermaid') bytes = toMermaid(elements, { links: opts.links });
  else if (opts.format === 'json') bytes = JSON.stringify({ type: 'squigly', version: 1, elements }, null, 2) + '\n';
  else throw new Error('Unknown format ' + opts.format);
  writeFileSync(file, bytes);
  return { path: file, bytes: Buffer.byteLength(bytes) };
}
