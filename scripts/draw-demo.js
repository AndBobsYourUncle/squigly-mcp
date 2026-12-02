// Joins a board and draws a small flowchart slowly, then leaves: for watching what the page
// shows while Claude draws.   node scripts/draw-demo.js '<room link>' [x] [y]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const [link, x = '1500', y = '0'] = process.argv.slice(2);
const client = new Client({ name: 'draw-demo', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/server.js', import.meta.url).pathname], stderr: 'inherit' }));
const call = async (n, a = {}) => {
  const r = await client.callTool({ name: n, arguments: a });
  if (r.isError) throw new Error(n + ': ' + r.content[0].text);
  return r.content.find((c) => c.type === 'text').text;
};
await call('join_board', { link });
await new Promise((r) => setTimeout(r, 3000));
console.log(await call('draw_mermaid', { x: Number(x), y: Number(y), speed: 'slow', source: 'flowchart LR\n  idea([You sketch]) --> look[Claude looks]\n  look -->|builds on it| more[Diagram grows]\n  more -.->|you edit| idea' }));
await new Promise((r) => setTimeout(r, 4000));
await call('leave_board');
await client.close();
