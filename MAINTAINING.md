# Maintaining squigly-mcp

## How it fits together

- `src/server.js`: the MCP tools and the instructions Claude gets.
- `src/crypto.js`: the page's `seal` / `unseal`. JSON, deflate-raw when that's smaller,
  AES-GCM with a random 12-byte IV and additional data `squigly1|<room>|<kind>|<id>`, base64url
  in 64-character pieces.
- `src/room.js`: the live connection, joined the way the Squigly page joins: a WebSocket to the
  relay, the same frames, every shape sealed. Writes are paced under the relay's rate and
  confirmed against the room snapshot, which can arrive before or instead of the relay message.
  Changes are seen from both and attributed by who sent them. The cursor message carries
  Claude's name, whether it is drawing (`a`) and the view followers get (`v`); it goes out on
  join and whenever someone joins, since a page only learns a name from a cursor.
- `src/board.js`: references, change tracking, undo, arrows following boxes, framing what's
  being drawn for followers.
- `src/bind.js`: explicit arrow attachment (`sb` / `eb` on an arrow), computed the same way as
  the page's. Keep the two in step.
- `src/graph.js`: reads a board back as a diagram, whoever drew it.
- `src/edit.js`: `edit_diagram` and the sliding relayout.
- `src/layout.js` (dagre), `src/sequence.js`, `src/mindmap.js`, `src/entity.js`,
  `src/mermaid.js`: laying diagrams out.
- `src/render.js`, `src/export.js`: the board as SVG, PNG, Mermaid and JSON.
- `src/meta.js`: per-board hints on this machine (node keys, known arrow connections).

## Staying compatible with Squigly

This server speaks the page's live format directly: the frames, the sealing, the shape fields
and the cursor message. When the page changes any of these, change this too.
`test/offline.test.js` runs a copy of the page's own `unseal` against what this seals; refresh
that copy when the page's sealing changes.

Older pages ignore fields they don't know. The drawing cue (`a`), the follower view (`v`) and
arrow attachments (`sb` / `eb`) all degrade that way.

`SQUIGLY_HOST` (undocumented for users) points the server at another relay host for testing.

## Tests

```sh
npm test                                   # offline
node scripts/smoke.js [--clear]            # live: every tool, plus a second visitor who edits
node scripts/demo.js [outdir]              # a board with every diagram kind; saves what Claude sees
node scripts/turn.js '<link>' [outdir]     # one turn: wait for you to draw, look, report
node scripts/draw-demo.js '<link>'         # draw slowly, to watch the page's drawing cues
```

The live scripts need the network. `smoke.js` and `demo.js` make a new board each run, and boards
are saved on squigly.app. Set `SQUIGLY_TEST_LINK` to a board link to reuse that board instead;
they clear it first.
