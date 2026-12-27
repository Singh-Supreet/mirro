# Mirro architecture

Mirro is a realtime collaborative whiteboard with an AI facilitator. This document covers how the pieces fit together, what is stored where, and the trade-offs behind those choices.

- [System diagram](#system-diagram)
- [Components](#components)
- [Data model](#data-model)
- [How the CRDT resolves conflicts](#how-the-crdt-resolves-conflicts)
- [How snapshots and updates are stored](#how-snapshots-and-updates-are-stored)
- [How AI edits stay undoable for everyone](#how-ai-edits-stay-undoable-for-everyone)
- [Permissions](#permissions)
- [Performance at 2,000 objects](#performance-at-2000-objects)
- [Trade-offs](#trade-offs)

## System diagram

```mermaid
flowchart LR
  subgraph Browser["Browser (React + Konva)"]
    YD["Y.Doc<br/>+ y-indexeddb (offline)"]
    UM["Y.UndoManager<br/>(own edits only)"]
    AW["Awareness<br/>cursors, selections"]
  end

  subgraph Server["Node server (one process per instance)"]
    API["REST API<br/>auth, workspaces, boards,<br/>objects, comments, versions, AI, eval"]
    SYNC["Sync server<br/>y-protocols over WebSocket<br/>role gate per message"]
    DOCS["DocManager<br/>live Y.Doc per board,<br/>persistence, compaction, restore"]
    WORKER["AI worker<br/>claims ai_jobs, calls LLM,<br/>applies ops"]
  end

  PG[("Postgres<br/>users, roles, update log,<br/>snapshots, versions,<br/>comments, ai_jobs")]
  REDIS[("Redis pub/sub<br/>mirro:board:{id}")]
  LLM["LLM<br/>Gemini / any OpenAI-compatible API"]
  OTHER["Other server instance"]

  Browser -- "HTTPS /api/*" --> API
  Browser <-- "WSS /sync/{board}?token=" --> SYNC
  API --> DOCS
  SYNC --> DOCS
  WORKER --> DOCS
  DOCS --> PG
  API --> PG
  WORKER --> PG
  WORKER --> LLM
  DOCS <--> REDIS
  REDIS <--> OTHER
```

Every path that changes a board ends in the same place: a Yjs transaction on that board's live `Y.Doc` held by `DocManager`. That covers a browser edit over the socket, a `POST/PATCH /objects` call, an AI job, a template and a version restore. From there one `doc.on('update')` handler fans the change out to sockets and to Redis and writes it to Postgres. This is why REST writes from the test hooks appear live on every canvas.

## Components

| Component | Where | Responsibility |
|---|---|---|
| Web client | `apps/web` | Konva canvas, tools, selection/transform, text editing, panels (comments, AI, history, share), exports. Holds a `Y.Doc` synced by `y-websocket` and persisted to IndexedDB for offline use. |
| Shared model | `packages/shared` | Object types, roles, `applyOps` (create/update/delete in one transaction, returning inverse ops), templates. Used by both client and server, so the two can't drift apart. |
| API | `apps/server/src/api` | Express routes. JWT bearer auth, role checks, eval hooks. |
| Sync server | `apps/server/src/sync/ws.ts` | y-protocols sync + awareness on `/sync/:boardId`. Authenticates the token on connect, then **drops document updates from viewers and commenters** (they still get awareness, so their cursors show). Custom message type 7 carries board events (AI progress, comment changes, restores). |
| Persistence | `apps/server/src/sync/docs.ts` | Loads a board (snapshot + log), batches updates into the log, compacts, records and restores versions, unloads idle boards. |
| Cross-instance bus | `apps/server/src/sync/bus.ts` | Redis pub/sub channel per board for updates, awareness and events. A local no-op bus when `REDIS_URL` is unset. |
| AI worker | `apps/server/src/ai` | Job queue in Postgres, task implementations (cluster, diagram, summary, critique), LLM client with heuristic fallbacks. Runs in the server process (`WORKER_MODE=inline`) or as its own process (`npm run worker`), which applies results through the server's internal API. |

## Data model

### The board document (CRDT)

One `Y.Doc` per board:

```
doc.getMap('objects'): Y.Map<id, Y.Map<field, value>>
  id → { id, type, x, y, w, h, text, fill, stroke, fontSize, z,
         from, to,            // connectors: ids of the bound objects
         createdBy }          // user id, or "ai:<jobId>"
```

`type` is one of `sticky | rect | ellipse | text | connector | frame`. Each object is a **nested `Y.Map`**, not a JSON blob, so concurrent edits to different fields of one object merge.

### Relational tables (Postgres)

```mermaid
erDiagram
  users ||--o{ workspace_members : "belongs to"
  workspaces ||--o{ workspace_members : has
  workspaces ||--o{ boards : contains
  boards ||--o{ board_members : has
  users ||--o{ board_members : "is"
  boards ||--o{ share_links : has
  boards ||--o{ board_updates : "update log"
  boards ||--o| board_snapshots : "compacted state"
  boards ||--o{ board_versions : history
  boards ||--o{ comments : has
  comments ||--o{ comments : replies
  users ||--o{ notifications : receives
  boards ||--o{ ai_jobs : runs

  users { text id PK  text email UK  text name  text password_hash }
  workspaces { text id PK  text name  text owner_id FK }
  workspace_members { text workspace_id PK  text user_id PK  text role }
  boards { text id PK  text workspace_id FK  text name  text created_by }
  board_members { text board_id PK  text user_id PK  text role }
  share_links { text token PK  text board_id FK  text role  bool revoked }
  board_updates { bigserial id PK  text board_id  bytea data }
  board_snapshots { text board_id PK  bytea data  bigint upto_id }
  board_versions { text id PK  text board_id  text label  bytea data  int object_count }
  comments { text id PK  text board_id FK  text object_id  text parent_id  text author_id  text body  bool resolved }
  notifications { text id PK  text user_id  text board_id  text kind  text payload  bool read }
  ai_jobs { text id PK  text board_id  text user_id  text kind  text status  int progress  text undo_ops  text redo_ops  bool undone  text locked_by }
```

- A user's role on a board is the **higher** of their `board_members` role and their `workspace_members` role.
- Comments reference objects by CRDT id (`object_id`). They live in Postgres rather than the CRDT, so mentions and notifications can be queried and permission-checked on the server.
- `ai_jobs.undo_ops` / `redo_ops` are JSON arrays of ops. Because they're stored with the job, undo works after a restart and from any instance.

## How the CRDT resolves conflicts

- **Different fields of the same object** (Alice drags a note while Bob edits its text): both changes survive, because each field is its own map entry.
- **The same field** (two people drag the same note): Yjs map entries are last-writer-wins, decided deterministically. Each write is an item with id `(clientID, clock)`. Concurrent writes to one key are ordered by Yjs's rules and ties break by `clientID`, so **every replica picks the same winner without coordination**. Nothing errors and nothing diverges. `scripts/stress.mjs` checks this: 10 clients fight over one object's `x` and every replica ends on the same value.
- **Delete vs edit:** deleting removes the object's entry from `objects`, and a concurrent field edit on the removed nested map has no visible effect. The delete wins.
- **Offline and reconnect:** the client keeps editing its local doc, persisted in IndexedDB. On reconnect, y-websocket exchanges *state vectors* (sync step 1/2), so each side sends exactly the updates the other is missing, and they merge as above. Updates are idempotent and commutative, so order and duplicates don't matter.

## How snapshots and updates are stored

```
board_updates   (id BIGSERIAL, board_id, data BYTEA)   append-only Yjs updates
board_snapshots (board_id PK, data BYTEA, upto_id)     compacted state + last update id it covers
board_versions  (id, board_id, label, data BYTEA, …)   restorable checkpoints
```

1. **Write path.** Every change to a live doc fires `doc.on('update')`. The server sends it to the board's sockets, publishes it to Redis, and queues it. Queued updates are merged (`Y.mergeUpdates`) and written as **one row per ~20 ms batch**. REST writes wait until their batch is durable before replying, so a `200` means the edit is in Postgres. Concurrent REST writes share one INSERT. Updates that arrive from Redis or come from loading are never written again; the instance that received the edit owns persisting it.
2. **Compaction.** After N log rows (default 200), and when a board goes idle, the server builds a fresh doc **from the database**: the current snapshot plus all rows ≤ `max(id)`. It writes the garbage-collected state as the new snapshot with `upto_id = max(id)` and deletes those rows. All of this happens in one transaction under `pg_advisory_xact_lock(board)`. Compaction only folds rows that are already committed and reads nothing from memory, so it's safe with two instances writing the same board.
3. **Load.** Snapshot + rows with `id > upto_id`, applied as one update. A 2,000-object board is a single ~200 KB blob.
4. **Versions.** Compaction records an "Auto-save" version at most every 10 minutes of activity, and users can save named versions. **Restore never rewinds CRDT history.** It diffs the version against the live doc and applies the creates, updates and deletes as one new forward transaction, so connected and offline clients merge it like any other edit. A "Before restore" version is saved first, so a restore can itself be undone.

`GET /api/boards/{id}/storage` (History → Storage in the UI) shows the snapshot size, pending log rows and the serving instance.

## How AI edits stay undoable for everyone

1. A request (`POST /api/boards/{id}/ai/{cluster|diagram|summary|critique}`) inserts an `ai_jobs` row with status `queued` and returns `202`.
2. A worker claims the oldest job with `SELECT … FOR UPDATE SKIP LOCKED`, so two workers never run the same job. Jobs stuck in `running` for over 5 minutes are requeued. Progress is written to the row and pushed to the board's sockets, which drives the progress bar for everyone.
3. The worker calls the model, validates the JSON and lays it out as a list of ops. If there is no key, the model is rate-limited, or the output is unusable, a deterministic heuristic produces the same shape.
4. The ops are applied in **one Yjs transaction** with origin `{kind: 'ai', jobId}`. The result syncs and persists like any other edit.
5. `applyOps` returns the **inverse ops**. Each inverse update carries `expect`, the value the AI wrote. They're stored in `ai_jobs.undo_ops`.
6. **Undo for everyone.** Any editor can undo from the AI panel or the toast. The requester's Ctrl+Z also undoes the job when it is their newest action. Undo applies the inverse ops as a new transaction, and **a field is only reverted if it still holds the AI's value**, so if someone moved a clustered note afterwards, their move is kept. AI-created objects are removed. `UPDATE … SET undone = true WHERE NOT undone` makes a double click harmless. Undo's own inverse is stored as `redo_ops`.
7. Each user's `Y.UndoManager` tracks only their own local origin. Ctrl+Z never reverts another person's edits, and reverts the AI's only through the job undo above.

Critique jobs leave comments on specific shapes instead of drawing. Undoing a critique deletes its comments, and redo re-creates them.

## Permissions

| Role | Read board | Cursor/presence | Comment | Edit objects, run AI | Manage members, share links |
|---|---|---|---|---|---|
| viewer | ✓ | ✓ | | | |
| commenter | ✓ | ✓ | ✓ (+ AI critique) | | |
| editor | ✓ | ✓ | ✓ | ✓ | |
| owner | ✓ | ✓ | ✓ | ✓ | ✓ |

Enforcement happens on the server in two places:
- **REST:** `perms.require(role)` middleware on every board route.
- **WebSocket:** the role is resolved at connect, and sync-step-2 and update messages from viewers and commenters are dropped before they reach the doc. Their awareness messages still go through, so their cursors show.

A client that hides the toolbar but sends edits anyway changes nothing.

Share links carry a role and can be revoked. Joining through one never lowers an existing member's role.

## Performance at 2,000 objects

- **Load:** one snapshot blob plus a short log tail. Measured with headless Chromium: 0.5–0.7 s cold and about 0.3 s warm to a rendered 2,000-object board.
- **Rendering:**
  - Only objects intersecting the viewport (plus a margin) are rendered.
  - Shapes are memoised on their field values.
  - Below 28% zoom, shapes switch to a "lite" mode with no text layout and no shadows.
  - CRDT changes reach React incrementally: `observeDeep` collects changed ids and flushes once per animation frame, rather than rebuilding the object list.
- **Server:** REST writes are batched into ~20 ms INSERTs, and compaction runs off the write path.

## Trade-offs

| Decision | Why | Cost |
|---|---|---|
| **Yjs with a field-level nested `Y.Map` per object** | Concurrent edits to different fields merge, and the REST API maps directly onto fields. | `text` is a plain string field, so two people typing in the *same* sticky at the *same* moment resolve last-writer-wins instead of interleaving characters. A `Y.Text` per object would fix that but makes the REST contract (`text` as a string) and the AI ops more complex. |
| **Server holds a live `Y.Doc` per board** | REST, AI and restore edits go through the same CRDT as the canvas and reach sockets instantly. | Memory grows with the number of active boards. Idle boards are compacted and unloaded after 60 s. |
| **Append-only log + periodic snapshot in Postgres** | Writes are cheap appends. Loads are one blob plus a short tail. History is kept as versions. | Compaction needs a lock and a transaction, and the log grows until the next compaction (bounded by `COMPACT_EVERY`). |
| **Restore as a forward diff** | Restore is a normal edit, so offline clients merge it and it's undoable. CRDT history never needs rewriting. | Restoring a very different version produces a large transaction. |
| **AI undo via stored inverse ops (not `Y.UndoManager`)** | Works for every user, on any instance, after a restart, and doesn't clobber later human edits (`expect` check). | Two undo mechanisms (personal UndoManager and job undo) have to be merged in the UI by timestamp. |
| **Job queue in Postgres (`SKIP LOCKED`), not a broker** | No extra infrastructure. Jobs survive restarts. Several workers are safe. | Polling latency (the server kicks the inline worker on enqueue to hide it). Not built for very high job volumes. |
| **Redis pub/sub for multi-instance** | Each instance keeps its own live doc and they converge through CRDT updates. Sticky sessions aren't needed. | Pub/sub is fire-and-forget. A missed message is repaired by the next sync with a client or by reloading from Postgres, not by Redis. |
| **Comments in Postgres, not in the CRDT** | Server-side permission checks, mention notifications and queries. | Comments sync over the event channel instead of the CRDT, so offline commenting isn't supported. |
| **Any OpenAI-compatible LLM + heuristic fallback** | Free tiers (Gemini, Groq) work out of the box, and grading never fails on rate limits. | Heuristic results are less insightful than the model's. The job message says when a fallback was used. |
| **One process serves API, sync and the built client** | One origin, no CORS for WebSockets, simple free-tier deploy. | API and sync scale together. Splitting them is possible because all coordination goes through Postgres and Redis. |
