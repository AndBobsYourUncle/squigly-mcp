// Live smoke test: runs the MCP server over stdio like Claude Code does and uses every tool
// on a new board, then a separate visitor (with only the link) checks what the room holds,
// moves a box the way a person in the browser would, and checks the arrows followed.
// Needs the network.
//
//   node scripts/smoke.js          on a new board: prints the link and leaves the board in place
//   node scripts/smoke.js --clear  clears it afterwards
//
// Every new board is a room saved on squigly.app until someone deletes it. To keep reusing
// one board, set SQUIGLY_TEST_LINK to its link: the test clears it before and after.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { parseRoomLink } from '../src/crypto.js';
import { absPoints } from '../src/geom.js';
import { Room } from '../src/room.js';
import { bounds } from '../src/shapes.js';

const problems = [];
const check = (ok, what) => {
  console.log((ok ? '  ok   ' : '  FAIL ') + what);
  if (!ok) problems.push(what);
};
const out = mkdtempSync(join(tmpdir(), 'squigly-smoke-'));

const client = new Client({ name: 'smoke', version: '0.0.0' });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [new URL('../src/server.js', import.meta.url).pathname],
    env: { ...process.env, SQUIGLY_SPEED: 'fast', SQUIGLY_STATE_DIR: out },
    stderr: 'inherit',
  }),
);
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  if (r.isError) throw new Error(`${name}: ${r.content[0].text}`);
  const t = r.content.find((c) => c.type === 'text');
  let parsed;
  try {
    parsed = JSON.parse(t.text);
  } catch {
    parsed = t.text;
  }
  return { r, data: parsed };
};

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log('tools:', tools.join(', '));

const reuse = process.env.SQUIGLY_TEST_LINK;
let link = reuse;
if (reuse) {
  await call('join_board', { link: reuse });
  await call('clear_board', { confirm: true });
  await call('set_title', { title: 'squigly-mcp smoke test' });
} else {
  link = (await call('new_board', { title: 'squigly-mcp smoke test' })).data.link;
  console.log('link:', link);
}

const flow = (
  await call('draw_mermaid', {
    source: `flowchart LR
      cc([Claude Code]) -->|stdio| mcp[squigly-mcp]
      mcp -->|encrypted ops| edge[Tessryx edge]
      edge -.->|relay| browser[Your browser]`,
  })
).data;
check(flow.drawn >= 10 && !flow.warning, `flowchart drawn (${flow.drawn} shapes)`);

const seq = (await call('draw_mermaid', { source: 'sequenceDiagram\n  User->>Page: draw\n  Page-->>Claude: encrypted op\n  Note over Page,Claude: the key stays in the link' })).data;
check(seq.kind === 'sequence' && seq.drawn > 5, 'sequence diagram drawn');
const er = (await call('draw_mermaid', { source: 'erDiagram\n  ROOM ||--o{ SHAPE : holds\n  ROOM {\n    string id PK\n    string title\n  }' })).data;
check(er.kind === 'er', 'ER diagram drawn');
const mm = (await call('draw_mermaid', { source: 'mindmap\n  root((Squigly))\n    Draw\n    Share\n    Claude' })).data;
check(mm.kind === 'mindmap', 'mind map drawn');

const edit = (await call('edit_diagram', { add_nodes: [{ label: 'Room state' }], add_edges: [{ from: 'Tessryx edge', to: 'Room state', label: 'saves' }], update_nodes: [{ ref: 'squigly-mcp', color: 'purple' }] })).data;
check(Object.keys(edit.added).length === 1 && edit.connected.length === 1 && edit.updated.length === 1, 'edit_diagram added, connected and restyled');

const hl = (await call('highlight', { refs: ['squigly-mcp'], seconds: 2 })).data;
check(hl.highlighted === 1, 'highlight drawn');
const note = (await call('add_note', { text: 'Only ciphertext reaches the server', ref: 'Tessryx edge', side: 'below' })).data;
check(!!note.note && !!note.arrow, 'sticky note with an arrow');

// A visitor with only the link: someone in a browser.
const visitor = new Room({ ...parseRoomLink(link), name: 'Smoke visitor' });
await visitor.open();
visitor.sendCursor(0, 0); // a browser sends its cursor (and so its name) all the time
await new Promise((r) => setTimeout(r, 1500));
const labels = visitor.list().map((e) => e.label || e.text).filter(Boolean);
check(labels.includes('Room state') && labels.includes('Only ciphertext reaches the server'), 'visitor decrypts the drawings');
check(visitor.title === 'squigly-mcp smoke test', 'visitor sees the title');

// The visitor moves "Your browser" far down, like a drag in the page, and draws a box of their own.
const browserBox = visitor.list().find((e) => e.label === 'Your browser');
const moved = { ...browserBox, y: browserBox.y + 400 };
await visitor.put(moved);
const mine = { id: 'visitorbox01', type: 'rect', x: browserBox.x + 260, y: browserBox.y + 400, w: 150, h: 70, z: 9999, seed: 5, stroke: '#2f9e44', opacity: 100, sw: 2, ss: 'solid', rough: 1, fill: 'transparent', fillStyle: 'hachure', label: 'Phone' };
await visitor.put(mine);
await new Promise((r) => setTimeout(r, 2500));
const relay = visitor.list().find((e) => e.type === 'arrow' && flow.edges.some((x) => x.id === e.id && x.to === 'browser'));
const end = absPoints(relay).pop();
const nb = bounds(visitor.elements.get(browserBox.id));
check(end[1] > nb.y - 20 && end[1] < nb.y + nb.h + 20, 'the arrow followed the box the visitor moved');

const look = await call('look_at_board');
const img = look.r.content.find((c) => c.type === 'image');
const txt = look.r.content.find((c) => c.type === 'text').text;
check(!!img && img.data.length > 1000, 'look_at_board returns an image');
check(/Smoke visitor added \[visitorbox01\]/.test(txt) && /Smoke visitor moved/.test(txt), 'look_at_board reports what the visitor did, by name');
check(/"Phone" \[visitorbox01\]/.test(txt), "look_at_board reads the visitor's box");

const built = (await call('edit_diagram', { add_edges: [{ from: 'Tessryx edge', to: 'Phone', label: 'relay', style: 'dashed' }] })).data;
check(built.connected[0]?.to === 'visitorbox01', "Claude connects to the visitor's box by its label");

// The visitor then edits Claude's new arrow; undo must leave it alone.
await new Promise((r) => setTimeout(r, 800));
const arrowNow = visitor.elements.get(built.connected[0].id);
await visitor.put({ ...arrowNow, stroke: '#e03131' });
await new Promise((r) => setTimeout(r, 1500));
const undone = (await call('undo')).data;
check(undone.kept.includes(built.connected[0].id), "undo keeps the arrow the visitor recoloured");

const svgPath = join(out, 'board.svg');
const mmdPath = join(out, 'board.mmd');
await call('export_board', { format: 'svg', path: svgPath });
await call('export_board', { format: 'mermaid', path: mmdPath });
check(readFileSync(svgPath, 'utf8').startsWith('<svg'), 'exported SVG');
check(/flowchart/.test(readFileSync(mmdPath, 'utf8')) && /Room state/.test(readFileSync(mmdPath, 'utf8')), 'exported Mermaid');

await visitor.close();
if (reuse || process.argv.includes('--clear')) await call('clear_board', { confirm: true });
await call('leave_board');
await client.close();
rmSync(out, { recursive: true, force: true });

if (problems.length) {
  console.error(`FAIL (${problems.length}): ${problems.join('; ')}`);
  process.exit(1);
}
console.log('OK');
