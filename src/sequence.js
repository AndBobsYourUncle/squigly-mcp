// Mermaid sequenceDiagram -> Squigly elements: participants across the top, dashed
// lifelines, a message per row (arrows with their text above), notes, and loop / alt / opt /
// par / critical / break blocks as labelled dashed frames.

import { makeElement, measureText, sizeForLabel, PALETTE } from './shapes.js';

const ROW = 58;
const MSG_FS = 16;

export function parseSequence(src) {
  const lines = String(src).replace(/\r/g, '').split('\n');
  const parts = [];
  const byId = new Map();
  const rows = [];
  const blocks = [];
  const stack = [];
  let autonumber = false;
  let n = 0;
  let title;

  const part = (id, label, kind) => {
    let p = byId.get(id);
    if (!p) {
      p = { id, label: label || id, kind: kind || 'participant' };
      byId.set(id, p);
      parts.push(p);
    } else {
      if (label) p.label = label;
      if (kind) p.kind = kind;
    }
    return p;
  };

  for (let raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line || /^sequenceDiagram\b/.test(line)) continue;
    let m;
    if ((m = /^title\s*:?\s*(.+)$/i.exec(line))) {
      title = m[1];
      continue;
    }
    if (/^autonumber\b/.test(line)) {
      autonumber = true;
      continue;
    }
    if (/^(activate|deactivate|create|destroy|links?|properties|details)\b/.test(line)) continue;
    if ((m = /^(participant|actor)\s+(\S+?)(?:\s+as\s+(.+))?$/.exec(line))) {
      part(m[2], m[3], m[1]);
      continue;
    }
    if ((m = /^note\s+(left of|right of|over)\s+([^:]+):\s*(.*)$/i.exec(line))) {
      const who = m[2].split(',').map((s) => s.trim());
      who.forEach((w) => part(w));
      rows.push({ kind: 'note', side: m[1].toLowerCase(), who, text: unbr(m[3]) });
      continue;
    }
    if ((m = /^(loop|alt|opt|par|critical|break|rect|box)\b\s*(.*)$/.exec(line))) {
      const b = { kind: m[1], label: m[1] === 'rect' || m[1] === 'box' ? '' : m[2], start: rows.length, splits: [] };
      stack.push(b);
      continue;
    }
    if ((m = /^(else|and|option)\b\s*(.*)$/.exec(line)) && stack.length) {
      stack[stack.length - 1].splits.push({ at: rows.length, label: m[2] });
      continue;
    }
    if (line === 'end') {
      const b = stack.pop();
      if (b) {
        b.end = rows.length;
        if (b.end > b.start && b.kind !== 'rect' && b.kind !== 'box') blocks.push(b);
      }
      continue;
    }
    // A -> B messages: ->> -->> -> --> -x --x -) --) and <<->> two-way, with +/- activations.
    if ((m = /^([^\s:+\-<>]+?)\s*(<<-->>|<<->>|-->>|->>|-->|->|--x|-x|--\)|-\))\s*([+-]?)\s*([^\s:]+?)\s*(?::\s*(.*))?$/.exec(line))) {
      const from = part(m[1]).id;
      const to = part(m[4]).id;
      const arrow = m[2];
      n++;
      rows.push({
        kind: 'msg',
        from,
        to,
        text: (autonumber ? n + '. ' : '') + unbr(m[5] || ''),
        dashed: arrow.startsWith('--') || arrow.startsWith('<<--'),
        head: !/^-?->$/.test(arrow) || arrow === '->>' || arrow === '-->>',
        both: arrow.startsWith('<<'),
        open: /\)$/.test(arrow),
        cross: /x$/.test(arrow),
      });
      continue;
    }
    throw new Error(`Couldn't read this sequence line: "${line}"`);
  }
  if (!parts.length) throw new Error('A sequence diagram needs at least one participant or message');
  return { parts, rows, blocks, title };
}

const unbr = (s) => String(s).replace(/<br\s*\/?>/gi, '\n').trim();

/** Lays a parsed sequence out at origin. Returns elements in drawing order. */
export function layoutSequence(seq, origin, z0) {
  let z = z0;
  const out = [];
  // Column widths: each participant's box, and room for the widest message between neighbours.
  const boxes = seq.parts.map((p) => sizeForLabel(p.label, p.kind === 'actor' ? 'ellipse' : 'rect', 20, 120, 220));
  const idx = new Map(seq.parts.map((p, i) => [p.id, i]));
  const gap = seq.parts.map(() => 60);
  for (const r of seq.rows) {
    if (r.kind !== 'msg' || r.from === r.to) continue;
    const a = Math.min(idx.get(r.from), idx.get(r.to));
    const b = Math.max(idx.get(r.from), idx.get(r.to));
    const need = measureText(r.text, MSG_FS).w + 40;
    const span = b - a;
    for (let i = a; i < b; i++) gap[i] = Math.max(gap[i], need / span - (boxes[i].w + boxes[i + 1].w) / 2 + 20);
  }
  for (const r of seq.rows) if (r.kind === 'msg' && r.from === r.to) {
    const i = idx.get(r.from);
    if (i < gap.length) gap[i] = Math.max(gap[i], measureText(r.text, MSG_FS).w + 70 - boxes[i].w / 2);
  }
  const xs = [];
  let x = origin.x;
  seq.parts.forEach((p, i) => {
    xs.push(x + boxes[i].w / 2);
    x += boxes[i].w + (gap[i] || 0);
  });
  const headH = Math.max(...boxes.map((b) => b.h));
  const top = origin.y;
  const firstRow = top + headH + 50;

  // Row heights (multi-line text needs more room).
  const rowY = [];
  let y = firstRow;
  for (const r of seq.rows) {
    const lines = r.text ? r.text.split('\n').length : 1;
    const extra = (lines - 1) * MSG_FS * 1.25 + (r.kind === 'note' ? 20 : 0) + (r.kind === 'msg' && r.from === r.to ? 24 : 0);
    // Make room for a block's label above its first row.
    const opens = seq.blocks.filter((b) => b.start === rowY.length).length + seq.blocks.flatMap((b) => b.splits).filter((s) => s.at === rowY.length).length;
    y += opens * 30;
    rowY.push(y + extra / 2);
    y += ROW + extra;
  }
  const bottom = y + 10;

  // Participants and their lifelines.
  const head = [];
  seq.parts.forEach((p, i) => {
    const b = boxes[i];
    const el = makeElement({ type: p.kind === 'actor' ? 'ellipse' : 'rect', x: xs[i] - b.w / 2, y: top + (headH - b.h) / 2, w: b.w, h: b.h, label: p.label }, z++);
    head.push(el);
    out.push(el);
    out.push(makeElement({ type: 'line', points: [[xs[i], top + headH + 6], [xs[i], bottom]], ss: 'dashed', sw: 1.5, stroke: '#868e96', rough: 0.3 }, z++));
  });

  // Blocks go under the messages (lower z), but are drawn as their first row comes up.
  const blockEls = new Map();
  for (const b of seq.blocks) {
    const ids = new Set();
    for (let i = b.start; i < b.end; i++) {
      const r = seq.rows[i];
      (r.kind === 'msg' ? [r.from, r.to] : r.who).forEach((w) => ids.add(idx.get(w)));
    }
    const lo = Math.min(...ids);
    const hi = Math.max(...ids);
    const x1 = xs[lo] - Math.max(boxes[lo].w / 2, 70) - 10;
    const x2 = xs[hi] + Math.max(boxes[hi].w / 2, 70) + 10 + (seq.rows.slice(b.start, b.end).some((r) => r.kind === 'msg' && r.from === r.to && idx.get(r.from) === hi) ? 70 : 0);
    const y1 = rowY[b.start] - 58;
    const y2 = rowY[b.end - 1] + 34;
    const pal = { loop: 'blue', alt: 'purple', opt: 'green', par: 'orange', critical: 'red', break: 'red' }[b.kind];
    const stroke = PALETTE[pal]?.stroke || '#868e96';
    const els = [makeElement({ type: 'rect', x: x1, y: y1, w: x2 - x1, h: y2 - y1, ss: 'dashed', sw: 1.5, rough: 0.4, stroke }, z0 - 1000 + out.length)];
    els.push(makeElement({ type: 'text', x: x1 + 10, y: y1 + 6, text: b.kind + (b.label ? ': ' + b.label : ''), fs: 15, stroke }, z++));
    for (const s of b.splits) {
      const sy = rowY[s.at] - 58;
      els.push(makeElement({ type: 'line', points: [[x1, sy], [x2, sy]], ss: 'dashed', sw: 1.2, stroke, rough: 0.3 }, z0 - 1000 + out.length + 1));
      if (s.label) els.push(makeElement({ type: 'text', x: x1 + 10, y: sy + 5, text: '[' + s.label + ']', fs: 15, stroke }, z++));
    }
    blockEls.set(b, els);
  }

  seq.rows.forEach((r, i) => {
    for (const b of seq.blocks) if (b.start === i) out.push(...blockEls.get(b));
    const ry = rowY[i];
    if (r.kind === 'note') {
      const cols = r.who.map((w) => idx.get(w));
      const tm = measureText(r.text, 15);
      const w = Math.max(tm.w + 28, r.side === 'over' && cols.length > 1 ? Math.abs(xs[Math.max(...cols)] - xs[Math.min(...cols)]) + 80 : 0, 100);
      const h = tm.h + 18;
      let nx;
      if (r.side === 'over') nx = (xs[Math.min(...cols)] + xs[Math.max(...cols)]) / 2 - w / 2;
      else if (r.side === 'left of') nx = xs[cols[0]] - 16 - w;
      else nx = xs[cols[0]] + 16;
      out.push(makeElement({ type: 'rect', x: nx, y: ry - h / 2 - 6, w, h, fill: '#ffec99', fill_style: 'solid', stroke: '#f08c00', label: r.text, fs: 15, rough: 0.5 }, z++));
      return;
    }
    const a = xs[idx.get(r.from)];
    const b = xs[idx.get(r.to)];
    const style = r.dashed ? 'dashed' : 'solid';
    let pts;
    let tx;
    let ty;
    const tm = measureText(r.text || ' ', MSG_FS);
    if (r.from === r.to) {
      pts = [[a + 2, ry - 12], [a + 50, ry - 12], [a + 50, ry + 14], [a + 6, ry + 14]];
      tx = a + 58;
      ty = ry - tm.h / 2 + 1;
    } else {
      const dir = Math.sign(b - a);
      pts = [[a + dir * 3, ry], [b - dir * 5, ry]];
      tx = (a + b) / 2 - tm.w / 2;
      ty = ry - tm.h - 6;
    }
    out.push(makeElement({ type: r.head || r.both ? 'arrow' : 'line', points: pts, ss: style, sw: 1.8, rough: 0.6 }, z++));
    if (r.both && r.from !== r.to) out.push(makeElement({ type: 'arrow', points: [pts[1], pts[0]], ss: style, sw: 1.8, rough: 0.6 }, z++));
    if (r.text) out.push(makeElement({ type: 'text', x: tx, y: ty, text: r.text, fs: MSG_FS }, z++));
  });

  if (seq.title) {
    const t = makeElement({ type: 'text', x: origin.x, y: origin.y - 44, text: seq.title, fs: 24 }, z++);
    out.unshift(t);
  }
  return { elements: out, participants: Object.fromEntries(seq.parts.map((p, i) => [p.id, head[i].id])) };
}
