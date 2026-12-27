# Mirro

A realtime collaborative whiteboard with an AI facilitator. Many people edit an infinite canvas at once without conflicts, offline edits merge when you reconnect, and an AI facilitator clusters sticky notes, turns text into diagrams, summarises the board and reviews system designs. Every AI result is an ordinary board edit that anyone can undo.

- **Live demo:** `https://<your-service>.onrender.com` (second instance: `https://<your-service-2>.onrender.com`)
- **Architecture, data model and trade-offs:** [ARCHITECTURE.md](ARCHITECTURE.md)
- **Stack:** TypeScript · React + Konva · Yjs (CRDT) · Node/Express + `ws` · Postgres (PGlite locally) · Redis pub/sub · Gemini (or any OpenAI-compatible model)

---

## Test logins

The live deployment runs with `SEED_DEMO=1`, which creates four accounts that share one workspace ("Demo team") and one board ("Sprint retro (demo)"):

| Role | Email | Password |
|---|---|---|
| Owner | `owner@mirro.demo` | `mirro-demo` |
| Editor | `editor@mirro.demo` | `mirro-demo` |
| Commenter | `commenter@mirro.demo` | `mirro-demo` |
| Viewer | `viewer@mirro.demo` | `mirro-demo` |

The login page also has one-click buttons for each role. To see collaboration, log in as different roles in different browsers (or a normal and an incognito window) and open the same board. You can also create your own account.

These are throwaway demo accounts with a public password. They only have access to the demo workspace.

## Test hooks (automated grading)

Enabled with `EVAL_HOOKS=1` (on in `render.yaml`).

| Method | Path | Notes |
|---|---|---|
| POST | `/api/eval/session` | → `{board_id, owner_token, editor_token, commenter_token, viewer_token}` (plus `board_url` and per-role `urls`) |
| GET | `/api/boards/{board_id}/objects` | → `{objects: [{id, type, x, y, w, h, text, ...}]}` |
| POST | `/api/boards/{board_id}/objects` | `{type: sticky\|rect\|ellipse\|text\|connector\|frame, x, y, w, h, text}` → `{id}`. Connectors also take `from`, `to` (object ids). |
| PATCH | `/api/boards/{board_id}/objects/{id}` | any subset of fields |

All need `Authorization: Bearer <token>`. Writes are Yjs transactions on the **same live document** browsers are connected to, so they appear on every open canvas immediately. Viewers and commenters get `403` on writes.

To open a board in a browser as a given role, use `/board/{board_id}?token={token}`. The token is kept in that tab's `sessionStorage`, so each tab can act as a different user.

## Setup

Requires Node 20+.

```bash
npm install
cp .env.example .env          # then edit .env: add LLM_API_KEY for real AI output
npm run dev                   # API + sync on :8787, web on :5173
```

Open http://localhost:5173. With `SEED_DEMO=1` (the default in `.env.example`) the demo logins above work locally too. Without `DATABASE_URL`, the database is embedded Postgres (PGlite) under `.data/`, so nothing else needs installing.

Production-style run (one process serves API, WebSocket sync and the built client):

```bash
npm run build && npm start                    # http://localhost:8787
```

### Environment variables (`.env.example`)

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8787` | HTTP + WebSocket port |
| `EVAL_HOOKS` | off | `1` enables `/api/eval/session` |
| `SEED_DEMO` | off | `1` creates the four demo logins |
| `DATABASE_URL` | empty → PGlite | Postgres connection string |
| `DATA_DIR` | `.data/pglite` | PGlite directory when `DATABASE_URL` is empty |
| `REDIS_URL` | empty → single instance | Redis for multi-instance fan-out |
| `JWT_SECRET` | dev value | Signs auth tokens. **Set a long random value in production.** |
| `LLM_API_KEY` | empty → heuristics | Gemini key from https://aistudio.google.com/apikey, or any OpenAI-compatible key |
| `LLM_MODEL` / `LLM_BASE_URL` | `gemini-3.5-flash-lite` / Gemini's OpenAI endpoint | e.g. Groq: `llama-3.3-70b-versatile` / `https://api.groq.com/openai/v1` |
| `WORKER_MODE` | `inline` | `inline`, `separate` (run `npm run worker`, needs `DATABASE_URL`) or `off` |
| `INTERNAL_SECRET` | dev value | Shared secret between a separate worker and the server |
| `SERVER_URL` | `http://localhost:8787` | Where a separate worker reaches the server |

### Tests

```bash
npm test                                                   # 30 unit + integration tests
npm run typecheck
node scripts/stress.mjs http://localhost:8787 --clients 10 # convergence check; works against the live URL too
```

The tests cover:
- the exact eval hook shapes and role enforcement on REST and WebSocket;
- REST writes appearing live on connected Yjs clients;
- offline edits merging on reconnect;
- compaction and reload, and version restore;
- comments, mentions and notifications;
- every AI task with undo/redo, including "keep later human edits" and a fake LLM;
- two server instances converging over a shared bus;
- the demo seed.

## Feature status

✅ means it works and has been verified as described in the last column.

| Area | Status | What's there | Verified by |
|---|---|---|---|
| **M1** Auth and permissions | ✅ | Email/password (bcrypt + JWT), workspaces with members, boards. Roles owner > editor > commenter > viewer are **checked on the server** for REST and for the WebSocket, where read-only roles' CRDT updates are dropped. Share links per role (`/join/{token}`) can be revoked and never downgrade an existing member. | Integration tests, browser test with 4 roles |
| **M2** Canvas | ✅ | Infinite pan (wheel, space-drag, middle mouse, hand tool) and zoom (Ctrl/⌘+wheel, pinch, buttons, fit). Sticky notes, rectangles, ellipses, text, connectors bound to shapes, frames (moving a frame moves its contents). Click, shift and marquee select; drag-move; resize handles; double-click to edit text; colours; duplicate; delete; arrow-key nudge. **Per-user undo/redo.** | Browser test |
| **M3** Realtime | ✅ | Yjs CRDT over WebSocket. Live cursors with names, others' selections, presence avatars. Offline editing (IndexedDB) with automatic merge on reconnect. A status pill shows Live or Offline. | Stress test (10 clients + REST writers, all replicas identical), offline-merge test |
| **M4** Persistence and history | ✅ | Append-only update log + snapshot compaction. Automatic and named versions. Restore is broadcast to everyone and is itself undoable. A 2,000-object board loads in ~0.6 s cold, ~0.3 s warm. | Tests, headless Chromium timing |
| **M5** Comments | ✅ | Threads on objects or the board, replies, resolve/reopen, `@mentions` with autocomplete, notifications (bell with unread count, links to the object), comment badges on the canvas. | Tests, browser test |
| **M6** AI facilitator | ✅ | Cluster selected notes into labelled frames · text → diagram (shapes + bound connectors, layered layout) · board summary with action items. Runs as an async job with a progress bar. The result lands as one CRDT transaction, and **any editor can undo it for everyone**. The requester's Ctrl+Z undoes it too. | Tests (heuristic + fake LLM), browser test |
| **G1** Export, templates | ✅ | PNG, SVG and PDF (whole board or the selection). Templates: retrospective, user journey, brainstorm. | Browser test (files downloaded and opened) |
| **G2** Smooth panning | ✅ | Viewport culling, memoised shapes, level-of-detail rendering when zoomed out, incremental CRDT → React updates. | ~31 fps panning 2,000 objects in software-rendered headless Chromium; faster with a GPU |
| **Bonus** Voice → stickies | ✅ | Web Speech API; say "next" to start a new note. | Needs Chrome or Edge (Firefox has no Web Speech API) |
| **Bonus** AI critique | ✅ | "Critique my system design" leaves comments on specific shapes. Undoable. | Tests |
| **Bonus** 2 instances + Redis | ✅ | `mirro` and `mirro-2` share Postgres and Redis. Open one board on both URLs and edits flow between them. | Multi-instance test with a shared bus; check live on Render |

**Known limitations**
- Two people typing in the *same* sticky at the *same instant* resolve last-writer-wins for the whole text, not character by character (see [trade-offs](ARCHITECTURE.md#trade-offs)).
- Comments need a connection; they are not queued offline.
- Render's free tier sleeps after 15 minutes idle, so the first request takes ~50 s to wake it.

## Deploy

**Render (free):** push the repo to GitHub, then *New → Blueprint* and select it. `render.yaml` creates:

- `mirro`: web service (API + sync + inline AI worker + built client) with `EVAL_HOOKS=1` and `SEED_DEMO=1`
- `mirro-2`: a second instance on the same Postgres and Redis (bonus)
- `mirro-db` (Postgres) and `mirro-redis` (Key Value)

`JWT_SECRET` and `INTERNAL_SECRET` are generated by Render and shared by both instances. Set `LLM_API_KEY` on both services when prompted.

Any Node 20 host works the same way: `npm ci --include=dev && npm run build`, then `npm start` with `DATABASE_URL` (and optionally `REDIS_URL`). Hosts that only run serverless functions (e.g. Vercel) don't fit: sync needs long-lived WebSockets and an in-memory document per board.

## AI usage log

### AI inside the product

| Feature | Model | Prompt contract | Fallback |
|---|---|---|---|
| Cluster notes | `gemini-3.5-flash-lite` via the OpenAI-compatible endpoint | Note ids + texts in; JSON `{themes: [{label, note_ids}]}` out, validated so every id is a real selected note | Keyword-overlap clustering |
| Text → diagram | same | Prompt in; JSON `{title, nodes: [{id, label, kind}], edges: [{from, to, label}]}` out; layout is done in code (layered) | Known architectures + `A -> B` parsing |
| Summary + action items | same | Board text in reading order; JSON `{summary, themes, action_items: [{text, owner}]}` out | Extractive summary |
| Critique | same | Shapes + connectors in; JSON `{comments: [{object_id, comment}], overall}` out, object ids validated | Rule-based checks (single points of failure, missing cache/queue, etc.) |

The model never writes to the board directly. It returns JSON that is validated and turned into ops by code, and the ops go through the same `applyOps` as every other edit. That keeps AI results undoable and stops a bad response from corrupting a board. The job message says when a fallback was used.

### AI used while building

| Tool | What it was used for | What was checked by hand |
|---|---|---|
| Claude Code | Planning the architecture from the brief; scaffolding the monorepo; drafting server, sync, persistence, AI-job and canvas code; writing tests, the stress script and these docs | Read and reviewed the code; ran the test suite, typecheck and stress test; tested every feature in a browser with several roles; checked the CRDT, storage and AI-undo designs against the Yjs docs |

Bugs found while testing and fixed:
- Typed characters were dropped while a new sticky's editor was opening.
- Two fast clicks at different spots counted as a double-click and created stray notes.
- Generated diagrams overlapped existing notes.
- Mention highlighting missed first-name mentions.
- REST throughput was slow until writes were batched.

## Project layout

```
packages/shared   object types, roles, CRDT ops + inverse (used by server AND client), templates
apps/server       api/  sync/  ai/  db.ts  app.ts  seed.ts  worker.ts   + test/
apps/web          src/board (canvas, shapes, panels, useBoard hook, exporters, voice)  src/pages
scripts/stress.mjs   concurrency / convergence check for any deployment
```

## Keyboard shortcuts

V select · H pan · N sticky · R rectangle · O ellipse · T text · C connector · F frame · Space+drag pan · Ctrl/⌘+wheel zoom · Enter / double-click edit · Del delete · Ctrl+D duplicate · Ctrl+A select all · arrows nudge · Ctrl+Z / Ctrl+Shift+Z undo/redo · Esc deselect
