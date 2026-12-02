// Demo board with every diagram kind; saves what Claude sees to <outdir>/look.png and the
// board's link to <outdir>/link.txt.
//   node scripts/demo.js [outdir]
// Draws on a new board (saved on squigly.app until deleted), or set SQUIGLY_TEST_LINK to
// reuse one: it is cleared first.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const S = process.argv[2] || mkdtempSync(join(tmpdir(), 'squigly-demo-'));
mkdirSync(S, { recursive: true });
const client = new Client({ name: 'look', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/server.js', import.meta.url).pathname], env: { ...process.env, SQUIGLY_SPEED: 'instant', SQUIGLY_STATE_DIR: S + '/st' } }));
const call = async (n, a = {}) => { const r = await client.callTool({ name: n, arguments: a }); if (r.isError) throw new Error(r.content[0].text); return r; };
const j = (r) => JSON.parse(r.content.find((c) => c.type === 'text').text);
let link = process.env.SQUIGLY_TEST_LINK;
if (link) {
  await call('join_board', { link });
  await call('clear_board', { confirm: true });
  await call('set_title', { title: 'All the diagram kinds' });
} else link = j(await call('new_board', { title: 'All the diagram kinds' })).link;
writeFileSync(S + '/link.txt', link);
await call('draw_mermaid', { x: 0, y: 0, source: 'flowchart TD\n  req([Request]) --> cache{In the edge cache?}\n  cache -->|yes| hit[Serve it]\n  cache -->|no| run[Run the workflow]\n  run -. store .-> hit\n  subgraph edge [Edge]\n    cache\n    hit\n  end' });
await call('draw_mermaid', { x: 700, y: 0, source: 'sequenceDiagram\n  autonumber\n  actor U as User\n  participant P as Page\n  participant E as Edge\n  U->>P: draws a box\n  P->>P: encrypt\n  P->>E: ops (ciphertext)\n  loop every tick\n    E-->>P: relay to others\n  end\n  Note over P,E: key never leaves the link' });
await call('draw_mermaid', { x: 0, y: 820, source: 'erDiagram\n  ROOM ||--o{ SHAPE : holds\n  ROOM ||--o{ VIEWER : has\n  ROOM {\n    string id PK\n    string title\n  }\n  SHAPE {\n    string id PK\n    string ciphertext\n  }' });
await call('draw_mermaid', { x: 900, y: 700, source: 'mindmap\n  root((Squigly))\n    Draw\n      Shapes\n      Freehand\n    Share\n      Live rooms\n    Claude\n      Diagrams\n      Notes' });
await call('add_note', { text: 'Edge caches the page', ref: 'Serve it', side: 'right' });
const look = await call('look_at_board');
const img = look.content.find((c) => c.type === 'image');
writeFileSync(S + '/look.png', Buffer.from(img.data, 'base64'));
console.log(look.content.find((c) => c.type === 'text').text.slice(0, 2500));
console.log('\nlink and picture in ' + S);
await call('leave_board'); await client.close();
