// Takes one turn on a board the way Claude would: join, wait for someone to draw, look,
// then build on what they drew. For trying the collaboration loop by hand.
//   node scripts/turn.js '<room link>' [outdir]
import { writeFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const [link, outDir] = process.argv.slice(2);
const client = new Client({ name: 'turn', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/server.js', import.meta.url).pathname], stderr: 'inherit' }));
const call = async (n, a = {}) => {
  const r = await client.callTool({ name: n, arguments: a });
  if (r.isError) throw new Error(n + ': ' + r.content[0].text);
  return r;
};
const textOf = (r) => r.content.find((c) => c.type === 'text').text;
console.log(textOf(await call('join_board', { link })));
console.log('waiting for someone to draw...');
const seen = await call('wait_for_changes', { timeout_seconds: 240, quiet_seconds: 3 });
const img = seen.content.find((c) => c.type === 'image');
if (img && outDir) writeFileSync(outDir + '/turn-look.png', Buffer.from(img.data, 'base64'));
console.log('--- what Claude saw ---\n' + textOf(seen).split('\n\n')[0]);
if (process.argv.includes('--build')) {
  const r = await call('edit_diagram', { add_edges: [{ from: 'Serve it', to: process.argv[process.argv.indexOf('--build') + 1], label: 'warms', style: 'dashed' }] });
  console.log('--- built ---\n' + textOf(r));
}
await new Promise((r) => setTimeout(r, 1500));
await call('leave_board');
await client.close();
