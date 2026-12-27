# Mirro — design

## Intent
A realtime collaborative whiteboard with an AI facilitator, built for a graded
Full-Stack "Scale" brief. Success = every mandatory item works on the live link
(automated tests: eval hooks, 6 browsers editing at once, 2,000-object load) and
the author can explain the CRDT, storage and AI-undo design in a walkthrough.

## Goals
- M1–M6 complete, G1–G2, bonuses: voice → stickies, AI critique → comments, 2-instance realtime via Redis.
- Test hooks exactly as specified, behind `EVAL_HOOKS=1`.
- Free to run: Render (web + Postgres + Key Value), free LLM tier (Gemini, OpenAI-compatible).

## Non-goals / anti-goals
- No conflicts or lost edits, ever: a feature that drops edits under concurrency is a failure even if it "works".
- AI must never be a hard dependency: without a key or under rate limits the features still return a valid, undoable result (heuristic fallback).

## Approaches considered
1. **Yjs + custom y-protocols WebSocket server + Postgres (chosen).** Mature CRDT, per-field LWW on nested Y.Maps, server-side permission filtering of sync messages, simple binary storage.
2. Automerge + automerge-repo: nicer history model but heavier docs and slower at 2,000 objects; less control over permission filtering.
3. Hosted sync (Liveblocks etc.): violates "build the sync server" and costs money.

## Architecture
- **web** (React + Vite + react-konva): canvas, viewport culling, Y.UndoManager per user, y-indexeddb offline cache, awareness cursors.
- **server** (Node, one process, separate modules):
  - `api/` — auth (bcrypt + JWT), workspaces, boards, roles, share links, comments/mentions/notifications, objects REST, versions, AI job endpoints, eval hooks.
  - `sync/` — y-protocols WebSocket server at `/sync/:boardId?token=`. Read-only roles (viewer, commenter) have Yjs update messages dropped server-side; awareness allowed.
  - `persistence` — every update appended to `board_updates`; compaction merges snapshot + rows ≤ maxId *from the DB* into a fresh doc (instance-safe), writes `board_snapshots`, deletes merged rows, and periodically records `board_versions`.
  - Redis pub/sub (optional, `REDIS_URL`) relays updates/awareness between instances.
- **worker** (`WORKER_MODE=inline|separate`): polls `ai_jobs`, calls LLM (or fallback), lays out a list of ops, applies them through the server's doc manager (inline) or `POST /api/internal/boards/:id/apply` (separate). Same code path = normal CRDT transaction broadcast to everyone.
- **DB**: Postgres via `DATABASE_URL`; PGlite (embedded Postgres) locally — one SQL dialect.

## Data model (CRDT)
`doc.getMap('objects')`: id → Y.Map{ type, x, y, w, h, text, fill, z, from, to, ... }.
Concurrent edits to different fields merge; same field → Yjs deterministic LWW (higher clock / clientID tiebreak). Delete vs edit → delete wins.

## AI undo
applyOps returns inverse ops with `expect` values. Undo applies inverse only where the current value still equals what the AI wrote (doesn't clobber later human edits); created objects are deleted. Stored in `ai_jobs.undo`, so it survives restarts; any editor can undo/redo from the AI panel; the requester's Ctrl+Z also undoes it when it is the newest history entry.

## Left to the builder
Visual design, exact layout algorithms, prompts, thresholds (compaction every 100 updates, version every 10 min of activity).
