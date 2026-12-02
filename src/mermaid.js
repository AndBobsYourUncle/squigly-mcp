// A Mermaid flowchart (the common subset) -> { direction, nodes, edges, groups } for
// layoutDiagram. Supported: `flowchart|graph TD|TB|LR|RL|BT`, node shapes [ ] ( ) ([ ])
// (( )) [[ ]] [( )] { } {{ }} >  ], quoted labels, edges --> --- -.-> -.- ==> === --o --x
// <-->, labels as -->|text| or -- text -->, chains (A --> B --> C), `A & B --> C`,
// subgraph ... end, %% comments and `;`. classDef, class, style, linkStyle and click
// lines are skipped. `:::class` suffixes are dropped.

const SHAPE_OPENERS = [
  ['(((', ')))', 'ellipse'],
  ['((', '))', 'ellipse'],
  ['([', '])', 'ellipse'],
  ['[[', ']]', 'rect'],
  ['[(', ')]', 'rect'],
  ['[/', '/]', 'rect'],
  ['[\\', '\\]', 'rect'],
  ['[/', '\\]', 'rect'],
  ['[\\', '/]', 'rect'],
  ['{{', '}}', 'rect'],
  ['[', ']', 'rect'],
  ['(', ')', 'rect'],
  ['{', '}', 'diamond'],
  ['>', ']', 'rect'],
];

const ID_RE = /^[\p{L}\p{N}_][\p{L}\p{N}_.]*/u;
const INLINE_LINK_RE = /^(<)?(--|==|-\.)\s+(.+?)\s+(-{2,}|={2,}|\.+-)(>|o|x)?/;
const LINK_RE = /^(<)?(-{2,}|={2,}|-\.+-)(>|o|x)?/;

function unquote(s) {
  s = s.trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') s = s.slice(1, -1);
  return s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/#quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function styleOf(body) {
  if (body.startsWith('=')) return 'thick';
  if (body.includes('.')) return 'dashed';
  return 'solid';
}

export function parseMermaid(src) {
  const lines = String(src).replace(/\r/g, '').split('\n');
  let direction = 'TB';
  let started = false;
  const nodes = new Map();
  const edges = [];
  const groups = [];
  const stack = [];
  let anon = 0;

  const touch = (id, label, shape) => {
    let n = nodes.get(id);
    if (!n) {
      n = { id, label: id };
      nodes.set(id, n);
    }
    // As in Mermaid, naming a node inside a subgraph puts it there, even if it was declared before.
    if (stack.length && !stack[stack.length - 1].nodes.includes(id)) stack[stack.length - 1].nodes.push(id);
    if (label !== undefined) n.label = label;
    if (shape) n.shape = shape;
    return n;
  };

  // Splits on ';' outside quotes and brackets.
  const statements = [];
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '');
    let cur = '';
    let q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      if (ch === ';' && !q) {
        statements.push(cur);
        cur = '';
      } else cur += ch;
    }
    statements.push(cur);
  }

  for (let st of statements) {
    st = st.trim();
    if (!st) continue;
    if (!started) {
      const h = /^(flowchart|graph)\b\s*(TD|TB|LR|RL|BT)?/i.exec(st);
      if (h) {
        started = true;
        const d = (h[2] || 'TB').toUpperCase();
        direction = d === 'TD' ? 'TB' : d;
        st = st.slice(h[0].length).trim();
        if (!st) continue;
      } else if (/^(sequenceDiagram|classDiagram|stateDiagram|erDiagram|gantt|pie|mindmap|journey|gitGraph)/.test(st)) {
        throw new Error('Only Mermaid flowcharts (flowchart / graph) are supported');
      } else {
        started = true; // be forgiving: no header means a TB flowchart
      }
    }
    if (/^(classDef|class|style|linkStyle|click|direction)\b/.test(st)) continue;
    const sg = /^subgraph\s+(.*)$/.exec(st);
    if (sg) {
      const rest = sg[1].trim();
      let id;
      let label;
      const m1 = /^([\p{L}\p{N}_.-]+)\s*\[(.*)\]\s*$/u.exec(rest);
      if (m1) {
        id = m1[1];
        label = unquote(m1[2]);
      } else if (/^"/.test(rest)) {
        label = unquote(rest);
        id = 'sg' + ++anon;
      } else {
        id = rest.split(/\s+/)[0];
        label = rest.includes(' ') ? unquote(rest.slice(id.length)) : id;
      }
      const grp = { id: 'g_' + id.replace(/[^\w]/g, '_'), label, nodes: [] };
      groups.push(grp);
      stack.push(grp);
      continue;
    }
    if (st === 'end') {
      stack.pop();
      continue;
    }
    parseStatement(st, touch, edges);
  }

  // Nested subgraphs: dagre wants each node in one group, so a node keeps its innermost.
  const seen = new Set();
  for (let i = groups.length - 1; i >= 0; i--) {
    groups[i].nodes = groups[i].nodes.filter((id) => !seen.has(id));
    groups[i].nodes.forEach((id) => seen.add(id));
  }

  return { direction, nodes: Array.from(nodes.values()), edges, groups: groups.filter((g) => g.nodes.length) };
}

function parseStatement(st, touch, edges) {
  let pos = 0;
  const ws = () => {
    while (pos < st.length && /\s/.test(st[pos])) pos++;
  };

  const node = () => {
    ws();
    const m = ID_RE.exec(st.slice(pos));
    if (!m) throw new Error(`Couldn't read a node at "${st.slice(pos, pos + 30)}"`);
    const id = m[0];
    pos += id.length;
    for (const [open, close, shape] of SHAPE_OPENERS) {
      if (!st.startsWith(open, pos)) continue;
      let p = pos + open.length;
      let text;
      if (st[p] === '"') {
        const q = st.indexOf('"', p + 1);
        if (q < 0) throw new Error('Unclosed quote in ' + st);
        text = st.slice(p + 1, q);
        p = q + 1;
        const end = st.indexOf(close, p);
        if (end < 0) throw new Error(`Missing "${close}" in ${st}`);
        p = end + close.length;
      } else {
        const end = st.indexOf(close, p);
        if (end < 0) throw new Error(`Missing "${close}" in ${st}`);
        text = st.slice(p, end);
        p = end + close.length;
      }
      pos = p;
      dropClass();
      return touch(id, unquote(text), shape);
    }
    dropClass();
    return touch(id);
  };

  const dropClass = () => {
    const m = /^:::[\w-]+/.exec(st.slice(pos));
    if (m) pos += m[0].length;
  };

  const group = () => {
    const list = [node()];
    for (;;) {
      ws();
      if (st[pos] !== '&') break;
      pos++;
      list.push(node());
    }
    return list;
  };

  const link = () => {
    ws();
    const rest = st.slice(pos);
    let m = INLINE_LINK_RE.exec(rest);
    let label;
    let body;
    let head;
    if (m) {
      label = m[3];
      body = m[2] + m[4];
      head = m[5];
    } else {
      m = LINK_RE.exec(rest);
      if (!m) return null;
      body = m[2];
      head = m[3];
    }
    pos += m[0].length;
    ws();
    if (st[pos] === '|') {
      const end = st.indexOf('|', pos + 1);
      if (end < 0) throw new Error('Unclosed |label| in ' + st);
      label = st.slice(pos + 1, end);
      pos = end + 1;
    }
    return { label: label !== undefined ? unquote(label) : undefined, style: styleOf(body), arrow: !!head };
  };

  let left = group();
  for (;;) {
    const l = link();
    if (!l) break;
    const right = group();
    for (const a of left)
      for (const b of right) {
        const e = { from: a.id, to: b.id, style: l.style, arrow: l.arrow };
        if (l.label) e.label = l.label;
        edges.push(e);
      }
    left = right;
  }
  ws();
  if (pos < st.length) throw new Error(`Couldn't read "${st.slice(pos, pos + 40)}"`);
}
