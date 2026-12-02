#!/usr/bin/env node
// squigly-mcp: lets an MCP client (Claude Code) work on a live Squigly board with people.
//
// It joins an end-to-end encrypted live room exactly as the page does and encrypts every
// shape here, with the key from the room link, so the server still only sees ciphertext.
// Open the same link in a browser to watch, draw, and ask Claude to look. See README.md.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { bindArrows } from './bind.js';
import { Board, SPEEDS } from './board.js';
import { parseRoomLink } from './crypto.js';
import { editDiagram } from './edit.js';
import { parseClass, parseEr } from './entity.js';
import { exportBoard } from './export.js';
import { BOXY, absPoints, findSpot } from './geom.js';
import { summarize } from './graph.js';
import { connect, layoutDiagram } from './layout.js';
import { parseMermaid } from './mermaid.js';
import { layoutMindmap, parseMindmap } from './mindmap.js';
import { toPng, toSvg } from './render.js';
import { Room } from './room.js';
import { layoutSequence, parseSequence } from './sequence.js';
import { COLOR_NAMES, PALETTE, TYPES, bounds, boundsOf, describe, makeElement, sizeForLabel } from './shapes.js';

const NAME = process.env.SQUIGLY_NAME || 'Claude';
const HOST = process.env.SQUIGLY_HOST || undefined;
const DEFAULT_SPEED = SPEEDS[process.env.SQUIGLY_SPEED] !== undefined ? process.env.SQUIGLY_SPEED : 'normal';
const log = (m) => process.stderr.write('[squigly-mcp] ' + m + '\n');

/** @type {Board | null} */
let board = null;

function need() {
  if (!board) throw new Error('Not on a board yet. Call new_board, or join_board with a squigly.app/#room=... link.');
  if (board.room.closed) throw new Error('The room closed: ' + (board.room.closeReason || 'unknown reason') + '. Join it again.');
  return board;
}

async function enter(opts) {
  if (board) await board.room.close();
  board = null;
  const room = new Room({ ...opts, host: HOST, name: opts.name || NAME, log });
  await room.open();
  board = new Board(room, log);
  board.speed = DEFAULT_SPEED;
  board.markLooked(); // from here on, look_at_board reports what others change
  return board;
}

const text = (obj) => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }] });
const tool = (fn) => async (args) => {
  try {
    const r = await fn(args || {});
    return r && r.content ? r : text(r);
  } catch (e) {
    return fail(e);
  }
};

/** Where new things go when Claude doesn't say: to the right of what's there. */
function freeSpot(b) {
  const all = boundsOf(b.drawing());
  if (!all) return { x: 0, y: 0 };
  return { x: Math.round(all.x + all.w + 160), y: Math.round(all.y) };
}

/** Glides the cursor to just past the bottom-right corner of the drawing, out of the way. */
async function park(b, ms = 400) {
  const all = boundsOf(b.drawing());
  if (all) await b.room.glideTo(all.x + all.w + 48, all.y + all.h + 48, ms);
}

// What people following Claude see. Zoom is quoted against a typical 1200x800 window: the
// page fits the view to each follower's own screen.
const VIEW_W = 1200;
const VIEW_H = 800;
/** A view that fits box with some margin, no smaller than minW x minH. */
function frameAround(box, minW, minH, pad = 80) {
  const w = Math.max(minW, box.w + pad * 2);
  const h = Math.max(minH, box.h + pad * 2);
  return { x: box.x + box.w / 2 - w / 2, y: box.y + box.h / 2 - h / 2, w, h };
}
const centerOf = (v) => v && { x: v.x + v.w / 2, y: v.y + v.h / 2 };
const inside = (p, v, m = 0) => p.x >= v.x + m && p.x <= v.x + v.w - m && p.y >= v.y + m && p.y <= v.y + v.h - m;
const containsBox = (v, k) => k.x >= v.x && k.y >= v.y && k.x + k.w <= v.x + v.w && k.y + k.h <= v.y + v.h;
const viewInfo = (v) => ({ x: Math.round(v.x), y: Math.round(v.y), w: Math.round(v.w), h: Math.round(v.h), zoom: +Math.min(VIEW_W / v.w, VIEW_H / v.h).toFixed(2) });

/** Draws freshly laid-out elements as one undoable step and remembers what connects to what. */
async function drawNew(b, name, elements, { keys = {}, links = [], parts = {} } = {}, speed) {
  const tx = b.begin(name);
  bindArrows(elements, links, (id) => b.get(id));
  const missed = await b.apply(tx, elements, speed);
  for (const [k, id] of Object.entries(keys)) b.meta.setKey(k, id);
  for (const l of links) b.meta.link(l.id, l.from_id ?? l.from, l.to_id ?? l.to, l.label_id ? [l.label_id] : []);
  for (const [id, ids] of Object.entries(parts)) if (ids.length) b.meta.setParts(id, ids);
  b.commit(tx);
  await park(b, SPEEDS[speed ?? b.speed] ? 400 : 0);
  return missed ? `${missed} shapes weren't confirmed by the room yet; they keep retrying.` : undefined;
}

function area(els) {
  const a = boundsOf(els);
  return a && { x: Math.round(a.x), y: Math.round(a.y), w: Math.round(a.w), h: Math.round(a.h) };
}

/** Deletes `replace` ids first (a previous version), returning where it was. */
async function clearForRedraw(b, replace, speed) {
  if (!replace || !replace.length) return null;
  const old = replace.map((r) => b.resolve(r)).map((id) => b.get(id)).filter(Boolean);
  const where = boundsOf(old);
  const tx = b.begin('remove previous version');
  await b.apply(tx, old.map((e) => ({ del: e.id })), speed === 'instant' ? 'instant' : 'fast');
  b.commit(tx);
  return where;
}

// ---------------------------------------------------------------- the server

const server = new McpServer(
  { name: 'squigly', version: '0.2.0' },
  {
    instructions: [
      'Work on a live Squigly whiteboard (squigly.app) together with the user, who watches and draws in their browser.',
      'Start with new_board (give the user the link to open) or join_board with a link they paste.',
      'When the user says to look, check, or see what they drew, call look_at_board: it shows you the board as an image, reads its structure (boxes, arrows and what they connect, labels, notes, sketches) and lists what others changed since you last looked. Use wait_for_changes when you are taking turns and want to react once the user stops drawing.',
      'New diagrams: draw_mermaid (flowchart, sequenceDiagram, mindmap, erDiagram, classDiagram) or draw_diagram (nodes + edges), both laid out for you.',
      'Changing a diagram that is already there, including one the user drew or edited: edit_diagram, which adds, connects, updates and removes by reference (an id, a node key you used, or the text on a box) and never redraws the rest, so the user\'s moves and styling survive. Prefer it over redrawing. Use relayout only when the user asks to tidy or rearrange.',
      'To point things out while explaining: highlight (a temporary ring), move_cursor, add_note (a sticky note). People who follow you see your view: move_cursor with frame or zoom chooses it, to walk them through a diagram part by part. undo takes back your last change without touching the user\'s edits. export_board saves the board as SVG, PNG, Mermaid or JSON.',
      'Coordinates are board pixels, x right and y down. The link holds the encryption key: treat it like a password.',
    ].join(' '),
  },
);

const colorDesc = `a palette name (${COLOR_NAMES.join(', ')}) or #hex`;
const speedSchema = z
  .enum(['instant', 'fast', 'normal', 'slow'])
  .optional()
  .describe(`How fast shapes appear, so people can follow along (default ${DEFAULT_SPEED}). instant for big changes nobody needs to watch`);
const refDesc = 'a shape: its id, a node key you used, or the text on it';

// ---------------------------------------------------------------- joining

server.registerTool(
  'new_board',
  {
    title: 'Start a new live board',
    description:
      'Creates a fresh end-to-end encrypted Squigly room and joins it. Returns the link: give it to the user to open in their browser so they can watch (and draw too). The room is saved, so the link keeps working later.',
    inputSchema: { title: z.string().optional().describe('Board title'), name: z.string().optional().describe(`Name on your cursor (default ${NAME})`) },
  },
  tool(async ({ title, name }) => {
    const b = await enter({ name });
    if (title) await b.room.setTitle(title);
    return {
      link: b.room.link,
      note: 'Share this link with the user. Anyone with it can view and edit; the part after # is the encryption key and never reaches the server.',
    };
  }),
);

server.registerTool(
  'join_board',
  {
    title: 'Join a live board',
    description: 'Joins an existing Squigly live room from its link (https://squigly.app/#room=<id>,<key>). Leaves any board you were on. Then look_at_board to see it.',
    inputSchema: { link: z.string().describe('The full room link, including the part after #'), name: z.string().optional() },
  },
  tool(async ({ link, name }) => {
    const p = parseRoomLink(link);
    if (!p) throw new Error('That is not a complete Squigly room link. It should end in #room=<id>,<key>.');
    const b = await enter({ ...p, name });
    return { joined: true, title: b.room.title || 'Untitled', shapes: b.drawing().length, link: b.room.link, next: 'Call look_at_board to see it.' };
  }),
);

server.registerTool(
  'leave_board',
  { title: 'Leave the board', description: 'Finishes sending, removes your cursor and disconnects. The board stays as it is.', inputSchema: {} },
  tool(async () => {
    if (!board) return 'Not on a board.';
    await board.room.close();
    board = null;
    return 'Left the board.';
  }),
);

// ---------------------------------------------------------------- looking

function lookResult(b, { refs, image = true, tags = true } = {}) {
  const changes = b.changesSinceLook();
  const g = b.graph();
  let els = b.drawing();
  let region;
  if (refs && refs.length) {
    const ids = refs.map((r) => b.resolve(r, g));
    const focus = boundsOf(ids.map((id) => b.get(id)));
    region = { x: focus.x - 120, y: focus.y - 120, w: focus.w + 240, h: focus.h + 240 };
    els = els.filter((e) => {
      const k = bounds(e);
      return !(k.x > region.x + region.w || k.x + k.w < region.x || k.y > region.y + region.h || k.y + k.h < region.y);
    });
  }
  b.markLooked();
  const people = b.room.people();
  const others = people.cursors.map((c) => c.name);
  const head = [
    `Board "${b.room.title || 'Untitled'}": ${b.drawing().length} shapes.` + (others.length ? ` Here now: ${others.join(', ')}.` : ' Nobody else has a cursor on it right now.'),
  ];
  if (changes === null) head.push('(First look: no earlier view to compare with.)');
  else if (!changes.length) head.push('Nothing changed since you last looked.');
  else {
    head.push(`Changed since you last looked (${changes.length}):`);
    for (const c of changes.slice(0, 60)) head.push(`- ${c.by} ${c.change} [${c.id}] ${c.what}`);
    if (changes.length > 60) head.push(`- ... and ${changes.length - 60} more`);
  }
  const content = [];
  if (image && els.length) {
    const tagIds = new Set([...g.nodes.map((n) => n.id), ...g.edges.map((e) => e.id), ...g.notes.map((n) => n.id), ...g.sketches.map((s) => s.id)]);
    const svg = toSvg(els, { region, tags: tags ? tagIds : false, pad: region ? 0 : 40 });
    content.push({ type: 'image', data: Buffer.from(toPng(svg, 1600)).toString('base64'), mimeType: 'image/png' });
    head.push(tags ? 'The image tags each shape with its id (purple).' : '');
  }
  content.push({ type: 'text', text: head.filter(Boolean).join('\n') + '\n\n' + summarize(g) });
  return { content };
}

server.registerTool(
  'look_at_board',
  {
    title: 'Look at the board',
    description:
      'Shows you the board as an image (each shape tagged with its id), reads its structure (boxes and the text in them, frames, arrows and what both ends attach to, arrow labels, free text, freehand sketches) and lists what other people added, moved, changed or deleted since you last looked, and who. Call it whenever the user asks you to look at or check the board, or before building on something they drew.',
    inputSchema: {
      focus: z.array(z.string()).optional().describe(`Zoom the image in around these shapes (${refDesc})`),
      image: z.boolean().optional().describe('false for the structure and changes only, no picture (default true)'),
      show_ids: z.boolean().optional().describe('Tag shapes with their ids in the image (default true)'),
    },
  },
  tool(async ({ focus, image, show_ids }) => lookResult(need(), { refs: focus, image: image !== false, tags: show_ids !== false })),
);

server.registerTool(
  'wait_for_changes',
  {
    title: 'Wait for the user to draw',
    description:
      'Waits until someone else changes the board and then pauses (so you see a finished thought, not half a stroke), then returns the same as look_at_board. For taking turns: "sketch it and I will tidy it", "circle what you mean". Returns early with nothing if the time runs out.',
    inputSchema: {
      timeout_seconds: z.number().min(5).max(600).optional().describe('Give up after this long (default 120)'),
      quiet_seconds: z.number().min(0.5).max(30).optional().describe('How long they must pause before you look (default 2.5)'),
    },
  },
  tool(async ({ timeout_seconds = 120, quiet_seconds = 2.5 }) => {
    const b = need();
    if (!b.lastLook) b.markLooked();
    const end = Date.now() + timeout_seconds * 1000;
    while (Date.now() < end) {
      const ch = b.changesSinceLook();
      if (ch && ch.length && Date.now() - b.room.lastOtherEditAt >= quiet_seconds * 1000) return lookResult(b, {});
      await new Promise((r) => setTimeout(r, 250));
    }
    return { changed: false, note: `Nobody changed the board in ${timeout_seconds} seconds.` };
  }),
);

server.registerTool(
  'get_board',
  {
    title: 'List the raw shapes',
    description: 'Every shape on the board with exact positions, sizes and styles, for precise edits. look_at_board is usually what you want.',
    inputSchema: { type: z.enum(TYPES).optional().describe('Only this kind of shape') },
  },
  tool(async ({ type }) => {
    const b = need();
    let list = b.drawing();
    if (type) list = list.filter((e) => e.type === type);
    return { title: b.room.title || 'Untitled', link: b.room.link, count: list.length, bounds: area(b.drawing()), people: b.room.people(), elements: list.map(describe) };
  }),
);

// ---------------------------------------------------------------- drawing new diagrams

const placeSchema = {
  x: z.number().optional().describe('Left edge on the board (default: to the right of what is already there)'),
  y: z.number().optional().describe('Top edge'),
  spacing: z.number().optional().describe('Gap multiplier, 0.5-3 (default 1)'),
  replace: z.array(z.string()).optional().describe('Shapes to delete first (a previous version), so the new one goes in their place. Prefer edit_diagram for changes.'),
  speed: speedSchema,
};

function originFor(b, args, where) {
  if (where && args.x === undefined && args.y === undefined) return { x: where.x, y: where.y };
  const spot = freeSpot(b);
  return { x: args.x ?? spot.x, y: args.y ?? spot.y };
}

function mermaidKind(src) {
  for (const raw of String(src).split('\n')) {
    const l = raw.replace(/%%.*$/, '').trim();
    if (!l) continue;
    if (/^(flowchart|graph)\b/i.test(l)) return 'flowchart';
    if (/^sequenceDiagram\b/.test(l)) return 'sequence';
    if (/^mindmap\b/.test(l)) return 'mindmap';
    if (/^erDiagram\b/.test(l)) return 'er';
    if (/^classDiagram(-v2)?\b/.test(l)) return 'class';
    if (/^(stateDiagram|gantt|pie|journey|gitGraph|timeline|quadrantChart|requirementDiagram|C4|sankey|xychart|block)/.test(l))
      throw new Error(`${l.split(/\s/)[0]} isn't supported. Supported: flowchart (graph), sequenceDiagram, mindmap, erDiagram, classDiagram.`);
    return 'flowchart';
  }
  throw new Error('The Mermaid source is empty');
}

server.registerTool(
  'draw_mermaid',
  {
    title: 'Draw a Mermaid diagram',
    description:
      'Draws Mermaid source as hand-drawn shapes, laid out for you. Supports flowchart/graph (shapes, labels, -->, -.->, ==>, -->|label|, &, chains, subgraphs), sequenceDiagram (participants, actors, ->> -->> -x -), notes, loop/alt/opt/par/critical/break blocks, autonumber), mindmap, erDiagram (entities with fields, cardinalities) and classDiagram (members, relationships). Returns ids keyed by node so you can edit_diagram it later.',
    inputSchema: { source: z.string().describe('Mermaid source'), ...placeSchema },
  },
  tool(async (args) => {
    const b = need();
    const kind = mermaidKind(args.source);
    const where = await clearForRedraw(b, args.replace, args.speed);
    const origin = originFor(b, args, where);
    const z0 = b.room.nextZ();
    if (kind === 'sequence') {
      const laid = layoutSequence(parseSequence(args.source), origin, z0);
      const warning = await drawNew(b, 'draw sequence diagram', laid.elements, { keys: laid.participants }, args.speed);
      return { kind, drawn: laid.elements.length, area: area(laid.elements), participants: laid.participants, warning };
    }
    if (kind === 'mindmap') {
      const laid = layoutMindmap(parseMindmap(args.source), origin, z0);
      const warning = await drawNew(b, 'draw mind map', laid.elements, { links: laid.links }, args.speed);
      return { kind, drawn: laid.elements.length, area: area(laid.elements), root: laid.root, warning };
    }
    const spec = kind === 'er' ? parseEr(args.source) : kind === 'class' ? parseClass(args.source) : parseMermaid(args.source);
    const laid = layoutDiagram({ ...spec, spacing: args.spacing }, origin, z0);
    const warning = await drawNew(b, 'draw ' + kind, laid.elements, { keys: laid.nodes, links: laid.edges, parts: laid.parts }, args.speed);
    return { kind, drawn: laid.elements.length, area: area(laid.elements), nodes: laid.nodes, edges: laid.edges, groups: Object.keys(laid.groups).length ? laid.groups : undefined, warning };
  }),
);

const nodeSchema = z.object({
  id: z.string().min(1).describe('Your key for the node, used by edges (and by edit_diagram later)'),
  label: z.string().optional().describe('Text shown in the box (defaults to the id). \\n for line breaks; long text wraps'),
  shape: z.enum(['rect', 'ellipse', 'diamond']).optional().describe('rect (default), ellipse (start/end, actors) or diamond (decisions)'),
  color: z.string().optional().describe(`Stroke and a light fill: ${colorDesc}`),
  fill: z.string().optional().describe('Fill override: palette name, #hex or transparent'),
  width: z.number().optional(),
  height: z.number().optional(),
});
const edgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  style: z.enum(['solid', 'dashed', 'dotted', 'thick']).optional(),
  arrow: z.boolean().optional().describe('false for a plain line (default true)'),
  color: z.string().optional(),
});

server.registerTool(
  'draw_diagram',
  {
    title: 'Draw a boxes-and-arrows diagram',
    description:
      'Draws nodes and the edges between them, laid out automatically in layers (direction TB, LR, BT or RL), with optional dashed group frames. You choose keys, labels, shapes and colors; it picks every coordinate. To change it afterwards use edit_diagram with the same keys.',
    inputSchema: {
      nodes: z.array(nodeSchema).min(1),
      edges: z.array(edgeSchema).optional(),
      groups: z.array(z.object({ id: z.string(), label: z.string().optional(), nodes: z.array(z.string()), color: z.string().optional() })).optional(),
      direction: z.enum(['TB', 'LR', 'BT', 'RL']).optional().describe('TB = top to bottom (default), LR = left to right'),
      font: z.enum(['hand', 'normal', 'code']).optional(),
      ...placeSchema,
    },
  },
  tool(async (args) => {
    const b = need();
    const where = await clearForRedraw(b, args.replace, args.speed);
    const laid = layoutDiagram(args, originFor(b, args, where), b.room.nextZ());
    const warning = await drawNew(b, 'draw diagram', laid.elements, { keys: laid.nodes, links: laid.edges, parts: laid.parts }, args.speed);
    return { drawn: laid.elements.length, area: area(laid.elements), nodes: laid.nodes, edges: laid.edges, groups: Object.keys(laid.groups).length ? laid.groups : undefined, warning };
  }),
);

// ---------------------------------------------------------------- changing what's there

server.registerTool(
  'edit_diagram',
  {
    title: 'Change a diagram on the board',
    description:
      "Changes what is already on the board, whoever drew it, without redrawing the rest: the user's moves, colours and text stay as they are. " +
      'Refer to shapes by id, by a node key you used before, or by the text on them (e.g. "API"). New nodes go next to what they connect to, continuing the flow; ' +
      'their arrows are drawn as they appear. remove takes a box\'s arrows and labels with it. relayout slides the connected boxes into a fresh tidy layout (only when asked to tidy or rearrange).',
    inputSchema: {
      add_nodes: z
        .array(
          z.object({
            key: z.string().optional().describe('Your key for it (default from the label)'),
            label: z.string(),
            shape: z.enum(['rect', 'ellipse', 'diamond']).optional(),
            color: z.string().optional().describe(colorDesc),
            fill: z.string().optional(),
            near: z.string().optional().describe(`Put it next to this (${refDesc}); default: whatever it connects to`),
            side: z.enum(['after', 'before', 'right', 'left', 'below', 'above']).optional().describe('after/before = along the flow (default after)'),
            width: z.number().optional(),
            height: z.number().optional(),
          }),
        )
        .optional(),
      add_edges: z
        .array(
          z.object({
            from: z.string().describe(`${refDesc}, or the key/label of a node added in this call`),
            to: z.string(),
            label: z.string().optional(),
            style: z.enum(['solid', 'dashed', 'dotted', 'thick']).optional(),
            arrow: z.boolean().optional(),
            color: z.string().optional(),
          }),
        )
        .optional(),
      update_nodes: z
        .array(
          z.object({
            ref: z.string().describe(refDesc),
            label: z.string().optional(),
            shape: z.enum(['rect', 'ellipse', 'diamond']).optional(),
            color: z.string().optional(),
            fill: z.string().optional(),
            style: z.enum(['solid', 'dashed', 'dotted']).optional(),
          }),
        )
        .optional(),
      remove: z.array(z.string()).optional().describe(`Shapes to remove (${refDesc}); a box takes its arrows with it`),
      relayout: z.boolean().optional().describe('Slide the connected boxes into a fresh layout afterwards (default false)'),
      direction: z.enum(['TB', 'LR', 'BT', 'RL']).optional().describe('Flow direction (default: read from the arrows already there)'),
      spacing: z.number().optional(),
      speed: speedSchema,
    },
  },
  tool(async (args) => {
    const b = need();
    const r = await editDiagram(b, args);
    await park(b, SPEEDS[args.speed ?? b.speed] ? 400 : 0);
    return r;
  }),
);

const shapeSchema = z.object({
  type: z.enum(TYPES),
  id: z.string().optional().describe('Optional id (lowercase letters, digits, _; up to 24)'),
  x: z.number().optional(),
  y: z.number().optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  label: z.string().optional().describe('Text inside a rect, ellipse or diamond'),
  text: z.string().optional().describe('The text of a text shape'),
  points: z.array(z.array(z.number()).length(2)).optional().describe('line/arrow/draw: absolute [x, y] board points (at most 64)'),
  from_id: z.string().optional().describe(`line/arrow: start at this shape (${refDesc})`),
  to_id: z.string().optional().describe('line/arrow: end at this shape'),
  closed: z.boolean().optional().describe('line: join the last point back to the first, making a shape (a triangle, a roof) that can take a fill. A line given a fill and 3+ points is closed for you'),
  stroke: z.string().optional().describe(colorDesc),
  fill: z.string().optional().describe('rect/ellipse/diamond or a closed line: palette name, #hex or transparent'),
  fill_style: z.enum(['hachure', 'cross', 'solid']).optional(),
  stroke_width: z.number().optional(),
  stroke_style: z.enum(['solid', 'dashed', 'dotted']).optional(),
  roughness: z.number().optional().describe('0 (clean) to 3 (sketchy); default 1'),
  font_size: z.number().optional(),
  font: z.enum(['hand', 'normal', 'code']).optional(),
  opacity: z.number().optional(),
});

function boxOf(e) {
  const k = bounds(e);
  return { ...e, x: k.x, y: k.y, w: k.w, h: k.h };
}

server.registerTool(
  'add_shapes',
  {
    title: 'Add shapes',
    description:
      'Adds individual shapes: rect, ellipse, diamond (with an optional label inside), text, line (closed: true with 3+ points makes a fillable shape such as a triangle), arrow (points, or from_id/to_id to join two shapes, which then stay joined when moved) and draw (a freehand stroke). For diagrams, draw_mermaid, draw_diagram and edit_diagram place things for you.',
    inputSchema: { shapes: z.array(shapeSchema).min(1).max(200), speed: speedSchema },
  },
  tool(async ({ shapes, speed }) => {
    const b = need();
    let z0 = b.room.nextZ();
    const made = new Map();
    const els = [];
    const links = [];
    for (const s of shapes) {
      let spec = s;
      let ends = null;
      if (s.from_id || s.to_id) {
        const find = (r) => made.get(r) || b.get(b.resolve(r));
        const A = find(s.from_id);
        const B = find(s.to_id);
        if (!A || !B) throw new Error('from_id and to_id must both name shapes');
        spec = { ...s, points: connect(boxOf(A), boxOf(B)) };
        ends = { from: A.id, to: B.id };
      }
      const el = makeElement(spec, z0++);
      made.set(el.id, el);
      if (s.id) made.set(s.id, el);
      if (ends) links.push({ id: el.id, ...ends });
      els.push(el);
    }
    const warning = await drawNew(b, 'add shapes', els, { links }, speed);
    return { ids: els.map((e) => e.id), warning };
  }),
);

server.registerTool(
  'update_shapes',
  {
    title: 'Change shapes',
    description:
      'Changes shapes by reference: move them (dx/dy, or new x/y), resize, relabel, recolor or restyle. Fields you leave out stay as they are, and arrows attached to a moved box follow it. For lines and arrows, `points` replaces the whole path.',
    inputSchema: {
      updates: z
        .array(shapeSchema.omit({ type: true, id: true }).extend({ ref: z.string().describe(refDesc), dx: z.number().optional(), dy: z.number().optional() }))
        .min(1)
        .max(200),
      speed: speedSchema,
    },
  },
  tool(async ({ updates, speed }) => {
    const b = need();
    const els = [];
    for (const u of updates) {
      const id = b.resolve(u.ref);
      const cur = b.get(id);
      const abs = boxOf(cur);
      const spec = { ...cur };
      if (cur.points) spec.points = absPoints(cur);
      // An arrow Claude moves or redraws on its own lets go of its shapes, as on the page.
      if (cur.type === 'arrow' && (u.points || u.dx || u.dy)) {
        delete spec.sb;
        delete spec.eb;
      }
      for (const [k, v] of Object.entries(u)) if (v !== undefined && !['dx', 'dy', 'ref', 'from_id', 'to_id'].includes(k)) spec[k] = v;
      const dx = u.dx || 0;
      const dy = u.dy || 0;
      if (spec.points && (dx || dy)) spec.points = spec.points.map((p) => [p[0] + dx, p[1] + dy]);
      else if (!spec.points) {
        spec.x = (u.x ?? abs.x) + dx;
        spec.y = (u.y ?? abs.y) + dy;
      }
      if (u.stroke !== undefined) spec.stroke = PALETTE[u.stroke] ? PALETTE[u.stroke].stroke : u.stroke;
      if (u.font_size !== undefined) spec.fs = u.font_size;
      if (u.font !== undefined) spec.ff = u.font;
      if (u.fill_style !== undefined) spec.fillStyle = u.fill_style;
      if (u.stroke_style !== undefined) spec.ss = u.stroke_style;
      if (u.stroke_width !== undefined) spec.sw = u.stroke_width;
      if (u.roughness !== undefined) spec.rough = u.roughness;
      els.push(makeElement(spec, cur.z));
    }
    const moved = els.filter((e) => BOXY.has(e.type)).map((e) => e.id);
    const follow = b.rerouteItems(moved, new Map(els.map((e) => [e.id, e])));
    const tx = b.begin('update shapes');
    const missed = await b.apply(tx, [...els, ...follow], speed);
    b.commit(tx);
    await park(b, SPEEDS[speed ?? b.speed] ? 400 : 0);
    return { updated: els.map((e) => e.id), warning: missed ? `${missed} not confirmed yet` : undefined };
  }),
);

server.registerTool(
  'delete_shapes',
  {
    title: 'Delete shapes',
    description: 'Removes exactly these shapes, for everyone. (edit_diagram remove also takes a box\'s arrows and labels.)',
    inputSchema: { refs: z.array(z.string()).min(1).max(500).describe(refDesc), speed: speedSchema },
  },
  tool(async ({ refs, speed }) => {
    const b = need();
    const ids = refs.map((r) => b.resolve(r));
    const tx = b.begin('delete shapes');
    await b.apply(tx, ids.map((id) => ({ del: id })), speed ?? 'fast');
    b.commit(tx);
    return { deleted: ids };
  }),
);

server.registerTool(
  'clear_board',
  {
    title: 'Clear the board',
    description: 'Deletes EVERY shape on the board, including what other people drew. Only when the user asks for a clean board. undo brings it back.',
    inputSchema: { confirm: z.literal(true).describe('Must be true') },
  },
  tool(async () => {
    const b = need();
    const ids = b.drawing().map((e) => e.id);
    const tx = b.begin('clear board');
    await b.apply(tx, ids.map((id) => ({ del: id })), 'instant');
    b.commit(tx);
    return { deleted: ids.length, note: 'undo restores it.' };
  }),
);

server.registerTool(
  'undo',
  {
    title: 'Undo your last change',
    description:
      "Takes back your last change(s) to the board (a drawing, an edit, a clear). Anything someone else has changed since is left as they made it, and reported as kept.",
    inputSchema: { steps: z.number().int().min(1).max(20).optional().describe('How many of your changes (default 1)'), speed: speedSchema },
  },
  tool(async ({ steps = 1, speed }) => {
    const b = need();
    if (!b.history.length) return { undone: [], note: 'Nothing of yours to undo in this session.' };
    const r = await b.undo(steps, speed ?? 'fast');
    return { ...r, note: r.kept.length ? `${r.kept.length} shapes were changed by someone since, so they were left as they are.` : undefined };
  }),
);

server.registerTool(
  'set_title',
  { title: 'Rename the board', description: "Sets the board's title for everyone.", inputSchema: { title: z.string().min(1).max(120) } },
  tool(async ({ title }) => {
    const b = need();
    return { title, confirmed: await b.room.setTitle(title) };
  }),
);

// ---------------------------------------------------------------- pointing things out

server.registerTool(
  'highlight',
  {
    title: 'Highlight shapes',
    description: 'Draws a ring around shapes while you talk about them, then takes it away by itself after a few seconds. Returns right away.',
    inputSchema: {
      refs: z.array(z.string()).min(1).max(20).describe(refDesc),
      color: z.string().optional().describe(`${colorDesc} (default red)`),
      seconds: z.number().min(1).max(120).optional().describe('How long it stays (default 6)'),
      frame: z.boolean().optional().describe('Bring the shapes into view for people following you if they are outside it (default true)'),
    },
  },
  tool(async ({ refs, color = 'red', seconds = 6, frame = true }) => {
    const b = need();
    const stroke = PALETTE[color] ? PALETTE[color].stroke : color;
    let z0 = b.room.nextZ();
    const rings = refs.map((r) => {
      const e = b.get(b.resolve(r));
      const k = bounds(e);
      const pad = 14;
      return makeElement(
        { type: e.type === 'ellipse' ? 'ellipse' : 'rect', x: k.x - pad, y: k.y - pad, w: k.w + pad * 2, h: k.h + pad * 2, stroke, sw: 3.5, rough: 1.8, opacity: 85 },
        z0++,
      );
    });
    for (const r of rings) b.meta.ephemeral.add(r.id);
    const box = boundsOf(rings);
    let framed = false;
    if (frame && box && !(b.room.viewport && containsBox(b.room.viewport, box))) {
      b.room.viewport = frameAround(box, 900, 560);
      b.room.announce();
      framed = true;
    }
    const tx = b.begin('highlight');
    await b.apply(tx, rings, 'fast', { keepView: true });
    setTimeout(async () => {
      try {
        if (!board || board !== b) return;
        await b.apply(b.begin('unhighlight'), rings.filter((r) => b.has(r.id)).map((r) => ({ del: r.id })), 'instant');
      } catch (e) {
        log('unhighlight: ' + e.message);
      }
    }, seconds * 1000);
    return { highlighted: refs.length, for_seconds: seconds, ...(framed ? { followers_see: viewInfo(b.room.viewport) } : {}) };
  }),
);

server.registerTool(
  'add_note',
  {
    title: 'Add a sticky note',
    description: 'Puts a sticky note on the board, next to a shape (with a short arrow to it) or in free space. It finds room so it covers nothing.',
    inputSchema: {
      text: z.string().min(1).max(400),
      ref: z.string().optional().describe(`Put it next to this (${refDesc})`),
      side: z.enum(['right', 'left', 'above', 'below']).optional().describe('Default right'),
      color: z.string().optional().describe('Palette name (default a yellow note)'),
      arrow: z.boolean().optional().describe('Draw an arrow to the shape (default true when ref is given)'),
      speed: speedSchema,
    },
  },
  tool(async ({ text: t, ref, side = 'right', color, arrow, speed }) => {
    const b = need();
    const pal = color && PALETTE[color] ? PALETTE[color] : { stroke: '#f08c00', fill: '#ffec99' };
    const size = sizeForLabel(t, 'rect', 18, 120, 240);
    const obstacles = b.drawing().map((e) => bounds(e));
    let target = null;
    let prefer = freeSpot(b);
    if (ref) {
      target = b.get(b.resolve(ref));
      const k = bounds(target);
      const gap = 70;
      prefer = {
        right: { x: k.x + k.w + gap, y: k.y + k.h / 2 - size.h / 2 },
        left: { x: k.x - gap - size.w, y: k.y + k.h / 2 - size.h / 2 },
        above: { x: k.x + k.w / 2 - size.w / 2, y: k.y - gap - size.h },
        below: { x: k.x + k.w / 2 - size.w / 2, y: k.y + k.h + gap },
      }[side];
    }
    const at = findSpot(size.w, size.h, { x: Math.round(prefer.x), y: Math.round(prefer.y) }, obstacles, 24);
    let z0 = b.room.nextZ();
    const note = makeElement({ type: 'rect', x: at.x, y: at.y, w: size.w, h: size.h, fill: pal.fill, fill_style: 'solid', stroke: pal.stroke, label: t, fs: 18, rough: 0.8 }, z0++);
    const els = [note];
    const links = [];
    if (target && arrow !== false) {
      const a = makeElement({ type: 'arrow', points: connect(note, boxOf(target)), stroke: pal.stroke, sw: 1.5, ss: 'dashed' }, z0++);
      els.push(a);
      links.push({ id: a.id, from: note.id, to: target.id });
    }
    const warning = await drawNew(b, 'add note', els, { links }, speed);
    return { note: note.id, arrow: els[1]?.id, warning };
  }),
);

server.registerTool(
  'move_cursor',
  {
    title: 'Move your cursor and what followers see',
    description:
      'Moves your cursor, which everyone on the board sees. Point at a shape while you explain it, or go to x/y. With none of the options, it parks just outside the drawing, out of the way. (Drawing tools already park it when they finish.)\n\n' +
      'People who click Follow on you see your view, zoom included. Choose it with frame (fit these shapes, or "all" for the whole board), zoom (1 = actual size, 2 = twice as close, 0.5 = further out, centred where the cursor goes) or view (an exact board rectangle). Use it to walk people through a diagram: frame a part, explain it, frame the next. The view stays until you change it or draw; pointing outside it pans it along at the same zoom. It can only steer people who are following you.',
    inputSchema: {
      ref: z.string().optional().describe(`Point at this (${refDesc})`),
      x: z.number().optional(),
      y: z.number().optional(),
      frame: z
        .union([z.literal('all'), z.array(z.string()).min(1).max(50)])
        .optional()
        .describe(`Show followers these shapes, fitted to their screen (${refDesc}), or "all" for the whole board`),
      zoom: z.number().min(0.1).max(4).optional().describe('Zoom for followers, centred where the cursor goes: 1 = actual size, 2 = closer, 0.5 = further out'),
      view: z
        .object({ x: z.number(), y: z.number(), w: z.number().min(50), h: z.number().min(50) })
        .optional()
        .describe('Exact board rectangle followers see (beats frame and zoom)'),
    },
  },
  tool(async ({ ref, x, y, frame, zoom, view }) => {
    const b = need();
    const out = {};
    let target = null;
    if (ref) {
      const id = b.resolve(ref);
      target = Room.anchorOf(b.get(id));
      out.pointing_at = id;
    } else if (typeof x === 'number' && typeof y === 'number') {
      target = { x, y };
      out.at = { x, y };
    }
    let vp = null;
    if (view) vp = { ...view };
    else if (frame) {
      const shapes = frame === 'all' ? b.drawing() : frame.map((r) => b.get(b.resolve(r)));
      const box = boundsOf(shapes);
      if (!box) throw new Error('The board is empty, so there is nothing to frame.');
      vp = frameAround(box, 480, 320);
    } else if (typeof zoom === 'number') {
      const c = target || b.room.cursorAt || centerOf(b.room.viewport) || { x: 0, y: 0 };
      vp = { x: c.x - VIEW_W / zoom / 2, y: c.y - VIEW_H / zoom / 2, w: VIEW_W / zoom, h: VIEW_H / zoom };
    } else if (target && b.room.viewport && !inside(target, b.room.viewport, 40)) {
      const v = b.room.viewport;
      vp = { x: target.x - v.w / 2, y: target.y - v.h / 2, w: v.w, h: v.h };
    }
    if (vp) b.room.viewport = vp;
    if (target) await b.room.glideTo(target.x, target.y, 400);
    else if (vp) b.room.announce();
    else {
      await park(b, 400);
      out.parked = true;
    }
    if (b.room.viewport) out.followers_see = viewInfo(b.room.viewport);
    return out;
  }),
);

// ---------------------------------------------------------------- saving

server.registerTool(
  'export_board',
  {
    title: 'Save the board to a file',
    description:
      'Writes the board (or some shapes and what connects them) to a file: svg or png (a picture), mermaid (a flowchart read back from the boxes and arrows, to keep in docs and redraw later) or json (the raw shapes). Relative paths are from the directory Claude Code was started in.',
    inputSchema: {
      format: z.enum(['svg', 'png', 'mermaid', 'json']),
      path: z.string().describe('File to write, e.g. docs/architecture.svg'),
      refs: z.array(z.string()).optional().describe(`Only these shapes, with the text in them and the arrows between them (${refDesc})`),
      theme: z.enum(['light', 'dark']).optional().describe('svg/png background (default light)'),
    },
  },
  tool(async ({ format, path, refs, theme }) => {
    const b = need();
    let els = b.drawing();
    if (refs && refs.length) {
      const g = b.graph();
      const keep = new Set(refs.map((r) => b.resolve(r, g)));
      for (const n of g.nodes) if (keep.has(n.id)) for (const t of [...(n.text_ids || []), ...(b.meta.parts.get(n.id) || [])]) keep.add(t);
      for (const e of g.edges) if (keep.has(e.from) && keep.has(e.to)) [e.id, ...(e.label_ids || [])].forEach((id) => keep.add(id));
      els = els.filter((e) => keep.has(e.id));
    }
    return exportBoard(els, { format, path, theme, links: b.meta.links });
  }),
);

// ---------------------------------------------------------------- lifecycle

async function shutdown() {
  try {
    if (board) await board.room.close();
  } finally {
    process.exit(0);
  }
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.stdin.on('end', shutdown);

await server.connect(new StdioServerTransport());
log('ready');
