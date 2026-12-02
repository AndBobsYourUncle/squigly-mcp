// Mermaid mindmap -> Squigly elements: the root in the middle, its branches split left and
// right, each branch in its own colour, children fanned out as a tidy tree.

import { makeElement, sizeForLabel, PALETTE } from './shapes.js';
import { edgeOf } from './layout.js';

const BRANCH_COLORS = ['blue', 'green', 'orange', 'purple', 'red'];
const LEVEL_GAP = 70;
const SIB_GAP = 18;

export function parseMindmap(src) {
  const lines = String(src).replace(/\r/g, '').split('\n');
  const stack = [];
  let root = null;
  for (const raw of lines) {
    const noComment = raw.replace(/%%.*$/, '');
    if (!noComment.trim() || /^\s*mindmap\b/.test(noComment)) continue;
    if (/^\s*(::icon|:::)/.test(noComment)) continue; // icons and classes: decoration
    const indent = noComment.match(/^\s*/)[0].replace(/\t/g, '    ').length;
    const { label, shape } = readNode(noComment.trim());
    const node = { label, shape, children: [], indent };
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    if (!stack.length) {
      if (root) throw new Error('A mindmap has one root; indent everything else under it');
      root = node;
    } else stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  if (!root) throw new Error('The mindmap is empty');
  return root;
}

function readNode(s) {
  s = s.replace(/:::.*$/, '').replace(/::icon\(.*?\)/, '').trim();
  const forms = [
    [/^[\w-]*\(\((.*)\)\)$/, 'ellipse'],
    [/^[\w-]*\)\)(.*)\(\($/, 'ellipse'],
    [/^[\w-]*\{\{(.*)\}\}$/, 'diamond'],
    [/^[\w-]*\[(.*)\]$/, 'rect'],
    [/^[\w-]*\((.*)\)$/, 'rect'],
    [/^[\w-]*\)(.*)\($/, 'rect'],
  ];
  for (const [re, shape] of forms) {
    const m = re.exec(s);
    if (m) return { label: unq(m[1]), shape };
  }
  return { label: unq(s), shape: null };
}

const unq = (s) => {
  s = String(s).trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  return s.replace(/<br\s*\/?>/gi, '\n').replace(/^`|`$/g, '');
};

function sizeOf(n, depth) {
  const fs = depth === 0 ? 24 : depth === 1 ? 20 : 17;
  const shape = depth === 0 ? n.shape || 'ellipse' : n.shape || 'rect';
  const s = sizeForLabel(n.label, shape, fs, depth === 0 ? 160 : 90, depth === 0 ? 260 : 220);
  return { ...s, fs, shape, h: Math.max(depth === 0 ? 90 : 44, s.h - (depth > 1 ? 12 : 0)) };
}

/** Height a subtree needs, stacking its children. */
function measure(n, depth) {
  n.size = sizeOf(n, depth);
  if (!n.children.length) return (n.span = n.size.h);
  const kids = n.children.reduce((t, c) => t + measure(c, depth + 1), 0) + SIB_GAP * (n.children.length - 1);
  return (n.span = Math.max(n.size.h, kids));
}

export function layoutMindmap(root, origin, z0) {
  measure(root, 0);
  // Split branches into two sides with about the same height.
  const right = [];
  const left = [];
  let hr = 0;
  let hl = 0;
  root.children.forEach((c, i) => {
    c.color = BRANCH_COLORS[i % BRANCH_COLORS.length];
    if (hr <= hl) {
      right.push(c);
      hr += c.span + SIB_GAP;
    } else {
      left.push(c);
      hl += c.span + SIB_GAP;
    }
  });
  const H = Math.max(hr, hl, root.size.h);
  const cx = 0;
  const cy = H / 2;
  root.box = { x: cx - root.size.w / 2, y: cy - root.size.h / 2, w: root.size.w, h: root.size.h };

  const place = (n, side, x0, yTop) => {
    // n spans [yTop, yTop + n.span]; its box sits in the middle of that.
    const y = yTop + n.span / 2 - n.size.h / 2;
    const x = side > 0 ? x0 : x0 - n.size.w;
    n.box = { x, y, w: n.size.w, h: n.size.h };
    let yy = yTop + (n.span - (n.children.reduce((t, c) => t + c.span, 0) + SIB_GAP * Math.max(0, n.children.length - 1))) / 2;
    for (const c of n.children) {
      c.color = n.color;
      place(c, side, side > 0 ? x + n.size.w + LEVEL_GAP : x - LEVEL_GAP, yy);
      yy += c.span + SIB_GAP;
    }
  };
  const stackSide = (list, side) => {
    const total = list.reduce((t, c) => t + c.span, 0) + SIB_GAP * Math.max(0, list.length - 1);
    let y = cy - total / 2;
    for (const c of list) {
      place(c, side, side > 0 ? root.box.x + root.box.w + LEVEL_GAP * 1.3 : root.box.x - LEVEL_GAP * 1.3, y);
      y += c.span + SIB_GAP;
    }
  };
  stackSide(right, 1);
  stackSide(left, -1);

  // Shift so the whole map's top-left is at origin.
  let minX = Infinity;
  let minY = Infinity;
  const walk = (n, f) => {
    f(n);
    n.children.forEach((c) => walk(c, f));
  };
  walk(root, (n) => {
    minX = Math.min(minX, n.box.x);
    minY = Math.min(minY, n.box.y);
  });
  walk(root, (n) => {
    n.box.x += origin.x - minX;
    n.box.y += origin.y - minY;
  });

  let z = z0;
  const out = [];
  const links = [];
  const draw = (n, depth, parentEl) => {
    const pal = PALETTE[n.color];
    const el = makeElement(
      {
        type: n.size.shape,
        ...n.box,
        label: n.label,
        fs: n.size.fs,
        stroke: depth === 0 ? undefined : pal.stroke,
        fill: depth === 0 ? '#e9ecef' : depth === 1 ? pal.fill : undefined,
        fill_style: depth <= 1 ? 'solid' : undefined,
        sw: depth === 0 ? 2.5 : 2,
      },
      z++,
    );
    out.push(el);
    if (parentEl) {
      const a = { ...parentEl };
      const b = { ...el };
      const p1 = edgeOf(a, [b.x + b.w / 2, b.y + b.h / 2], 2);
      const p2 = edgeOf(b, [a.x + a.w / 2, a.y + a.h / 2], 2);
      const mx = (p1[0] + p2[0]) / 2;
      const line = makeElement({ type: 'line', points: [p1, [mx, p1[1]], [mx, p2[1]], p2], stroke: pal.stroke, sw: depth === 1 ? 3 : 2, rough: 1.2 }, z++);
      out.push(line);
      links.push({ id: line.id, from: parentEl.id, to: el.id });
    }
    n.el = el;
    n.children.forEach((c) => draw(c, depth + 1, el));
  };
  draw(root, 0, null);
  return { elements: out, root: root.el.id, links };
}
