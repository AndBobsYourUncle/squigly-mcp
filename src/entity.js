// Mermaid erDiagram and classDiagram -> a diagram spec of entity boxes (a title, a rule
// and the fields) joined by labelled relationships, for layoutDiagram.

const CARD = { '||': '1', '|o': '0..1', 'o|': '0..1', '}|': '1..n', '|{': '1..n', '}o': '0..n', 'o{': '0..n' };

export function parseEr(src) {
  const lines = String(src).replace(/\r/g, '').split('\n');
  const ents = new Map();
  const edges = [];
  let cur = null;
  let direction = 'LR';
  const ent = (name) => {
    if (!ents.has(name)) ents.set(name, { title: name, lines: [] });
    return ents.get(name);
  };
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line || /^erDiagram\b/.test(line)) continue;
    let m;
    if ((m = /^direction\s+(TB|TD|LR|RL|BT)$/.exec(line))) {
      direction = m[1] === 'TD' ? 'TB' : m[1];
      continue;
    }
    if (cur) {
      if (line === '}') {
        cur = null;
        continue;
      }
      // type name [PK|FK|UK, ...] ["comment"]
      const f = /^(\S+)\s+(\S+)(?:\s+((?:PK|FK|UK)(?:\s*,\s*(?:PK|FK|UK))*))?(?:\s+"(.*)")?$/.exec(line);
      if (f) cur.lines.push(`${f[2]}: ${f[1]}${f[3] ? ' ' + f[3].replace(/\s+/g, '') : ''}`);
      else cur.lines.push(line);
      continue;
    }
    if ((m = /^([\w-]+)(?:\s*\[\s*"?(.*?)"?\s*\])?\s*\{\s*$/.exec(line))) {
      cur = ent(m[1]);
      if (m[2]) cur.title = m[2];
      continue;
    }
    if ((m = /^([\w-]+)\s+([|}o][|o])(--|\.\.)([|o][|{o])\s+([\w-]+)\s*:\s*"?(.*?)"?$/.exec(line))) {
      ent(m[1]);
      ent(m[5]);
      const a = CARD[m[2]] || '?';
      const b = CARD[m[4]] || '?';
      edges.push({ from: m[1], to: m[5], label: `${m[6]} (${a} : ${b})`.trim(), arrow: false, style: m[3] === '..' ? 'dashed' : 'solid' });
      continue;
    }
    if ((m = /^([\w-]+)$/.exec(line))) {
      ent(m[1]);
      continue;
    }
    throw new Error(`Couldn't read this erDiagram line: "${line}"`);
  }
  if (!ents.size) throw new Error('The erDiagram has no entities');
  return {
    direction,
    nodes: Array.from(ents, ([id, e]) => ({ id, entity: e })),
    edges,
  };
}

const REL = [
  ['<|--', 'inherits', 'to', true],
  ['--|>', 'inherits', 'from', true],
  ['*--', 'composed of', 'to', false],
  ['--*', 'composed of', 'from', false],
  ['o--', 'has', 'to', false],
  ['--o', 'has', 'from', false],
  ['<--', '', 'to', true],
  ['-->', '', 'from', true],
  ['<..', '', 'to', true],
  ['..>', '', 'from', true],
  ['..|>', 'implements', 'from', true],
  ['<|..', 'implements', 'to', true],
  ['--', '', 'from', false],
  ['..', '', 'from', false],
];

export function parseClass(src) {
  const lines = String(src).replace(/\r/g, '').split('\n');
  const classes = new Map();
  const edges = [];
  let cur = null;
  let direction = 'TB';
  const cls = (name) => {
    name = name.replace(/~.*?~/g, '');
    if (!classes.has(name)) classes.set(name, { title: name, lines: [] });
    return classes.get(name);
  };
  const ops = REL.map((r) => r[0]).sort((a, b) => b.length - a.length);
  for (const raw of lines) {
    const line = raw.replace(/%%.*$/, '').trim();
    if (!line || /^classDiagram(-v2)?\b/.test(line)) continue;
    let m;
    if ((m = /^direction\s+(TB|TD|LR|RL|BT)$/.exec(line))) {
      direction = m[1] === 'TD' ? 'TB' : m[1];
      continue;
    }
    if (cur) {
      if (line === '}') cur = null;
      else cur.lines.push(line);
      continue;
    }
    if ((m = /^class\s+([\w~<>,]+)(?:\["?(.*?)"?\])?\s*\{?\s*$/.exec(line))) {
      const c = cls(m[1]);
      if (m[2]) c.title = m[2];
      if (line.endsWith('{')) cur = c;
      continue;
    }
    if ((m = /^<<(\w+)>>\s+(\w+)$/.exec(line))) {
      cls(m[2]).title = `«${m[1]}» ${cls(m[2]).title}`;
      continue;
    }
    if ((m = /^([\w~]+)\s*:\s*(.+)$/.exec(line)) && !ops.some((o) => line.includes(o))) {
      cls(m[1]).lines.push(m[2]);
      continue;
    }
    // A "1" <|-- "many" B : label
    const op = ops.find((o) => line.includes(' ' + o + ' ') || new RegExp(`[\\w"]\\s*${o.replace(/[|*.()]/g, '\\$&')}\\s*[\\w"]`).test(line));
    if (op) {
      const i = line.indexOf(op);
      const left = line.slice(0, i).trim();
      let right = line.slice(i + op.length).trim();
      let label = '';
      const colon = right.indexOf(':');
      if (colon >= 0) {
        label = right.slice(colon + 1).trim();
        right = right.slice(0, colon).trim();
      }
      const lm = /^([\w~]+)(?:\s+"([^"]*)")?$/.exec(left);
      const rm = /^(?:"([^"]*)"\s+)?([\w~]+)$/.exec(right);
      if (!lm || !rm) throw new Error(`Couldn't read this classDiagram line: "${line}"`);
      const a = lm[1].replace(/~.*?~/g, '');
      const b = rm[2].replace(/~.*?~/g, '');
      cls(a);
      cls(b);
      const [, word, toward, head] = REL.find((r) => r[0] === op);
      const card = lm[2] || rm[1] ? ` (${lm[2] || ''}${lm[2] && rm[1] ? ' : ' : ''}${rm[1] || ''})` : '';
      const text = [label || word].filter(Boolean).join(' ') + card;
      const from = toward === 'to' ? b : a;
      const to = toward === 'to' ? a : b;
      edges.push({ from, to, label: text.trim() || undefined, arrow: head, style: op.includes('..') ? 'dashed' : 'solid' });
      continue;
    }
    if ((m = /^([\w~]+)$/.exec(line))) {
      cls(m[1]);
      continue;
    }
    throw new Error(`Couldn't read this classDiagram line: "${line}"`);
  }
  if (!classes.size) throw new Error('The classDiagram has no classes');
  return { direction, nodes: Array.from(classes, ([id, e]) => ({ id, entity: e })), edges };
}
