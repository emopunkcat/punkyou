# punkyou

Opt-in user learning for pi. Captures redacted turns, extracts durable
facts in the background, stores them in SQLite, injects relevant records
into later turns. SQLite is the only store. No external service.

Current instructions override stored records. The injected block says so.

**Off until `/punkyou optin`.** Fresh DB: `learning_enabled=0`. Upgrading:
opt in again.

## Flow

```mermaid
flowchart TD
  P["User prompt"] -->|"before_agent_start"| CAP["Capture turn (redacted)"]
  CAP --> DB[("SQLite turns")]
  DB --> W["Worker: claim batch"]
  W --> EX["Extract candidates (model)"]
  EX --> GATE{"Provenance gates"}
  GATE -->|"user quote"| US["user-stated"]
  GATE -->|"elsewhere in transcript"| OBS["observed"]
  GATE -->|"unverified"| INF["inferred"]
  US --> REC["Records + revisions + evidence"]
  OBS --> REC
  INF -->|"allow_inference"| REC
  INF -.->|"off by default"| DROP["Dropped"]
  REC --> INJ["Select + render block"]
  INJ --> CTX["context hook: insert before current prompt"]
  CTX --> LLM["LLM call (current instructions win)"]
  CMD["/punkyou commands"] --> REC
  CMD --> W
```

## Pipeline

1. **Capture.** Settled turn -> redacted prompt+reply stored in SQLite.
   Redact before truncation. `#nomem`/`#skip` prompts never captured.
   Aborted/superseded turns are preserved, never deleted.
2. **Extract.** Single-flight worker, batches of `max_turns`. Model
   proposes candidates. Provenance recomputed from verbatim quotes:
   user turn = `user-stated`, elsewhere = `observed`, unverified =
   `inferred`. Negation/quoted-speech heuristics only downgrade.
   Unparseable output fails the batch (turns stay pending, backoff).
   `[]` is a valid result.
3. **Store.** Transactional records/revisions/evidence. Single-valued:
   `preference`, `correction`, `environment`, `decision`. Multi-valued:
   `relation`, `pattern`, `style`, `hypothesis`. Hypotheses and inferred
   style start `candidate`; need 2 distinct supporting turns or your
   confirm. Contrary evidence >= supporting demotes unconfirmed active
   records. Inferred items dropped unless inference allowed.
4. **Inject.** Active in-scope records ranked: standing
   user-stated/user-confirmed preferences/corrections first, then prompt
   token overlap. Capped by records and chars; whole records only.
   Inferred needs `allow_inference`. Hypotheses need `apply_hypotheses`.

## Commands

| Command | Effect |
|---|---|
| `/punkyou`, `/punkyou session` | Process pending turns now, report counts |
| `/punkyou status` | Flags, turn/record counts |
| `/punkyou show ID` | Record detail: revisions, evidence, scope, expiry |
| `/punkyou confirm ID` | Latest revision -> `user-confirmed`; activates held hypotheses |
| `/punkyou correct ID VALUE` | Append user correction revision |
| `/punkyou reject ID` | Reject; exclude from injection |
| `/punkyou forget ID` | Confirm; hard-delete record, revisions, evidence |
| `/punkyou forget-all` | Confirm; delete all records |
| `/punkyou pause`, `/punkyou resume` | Stop/resume capture+injection. Persisted |
| `/punkyou optin` | Enable. Second dialog optionally allows inference |
| `/punkyou optout` | Disable. Records kept |
| `/punkyou hypotheses` | Hypotheses + inferred style, with evidence counts |
| `/punkyou review [count]` | Walk unconfirmed records one by one: keep / reject / correct / skip / stop |
| `/punkyou why ID` | Last injections of a record |
| `/punkyou export` | Write agent-dir export JSON, mode `0600` |
| `/punkyou retry` | Reset failed turns, process now |
| `/punkyou eval` | Offline replay eval; write report JSON, mode `0600` |

Ambiguous ID prefixes are rejected, never guessed.

## Config

Precedence: process env, then global file, then repo-local allow-list.
Global file: `$PI_CODING_AGENT_DIR/punkyou.json` (default `~/.pi/agent/`).

Repo-local `.pi/punkyou.json`: only `learn_model`, `max_turns`, `debug`,
`temporary_days`, `shutdown_budget_ms`, `inject_max_records`,
`inject_max_chars`. Never `disabled`.

`PUNKYOU_DISABLED=1|true`: env disable, applied after all files. Files
cannot clear it. Only `/punkyou` registers.

| Key | Default |
|---|---|
| `learn_model` | active session model (`provider/modelId`) |
| `max_turns` | `10` |
| `debug` | `false`; log: agent-dir `punkyou.log` |
| `temporary_days` | `7` |
| `shutdown_budget_ms` | `10000` |
| `inject_max_records` | `8` |
| `inject_max_chars` | `2000` |
| `turn_char_limit` | `2000` |
| `PUNKYOU_DB` env | agent-dir `punkyou.db` |

Env: `PUNKYOU_MODEL`, `PUNKYOU_DISABLED`, `PUNKYOU_DB`.

## Privacy, deletion

- Forget: hard-deletes record/revisions/evidence in one transaction.
  Nothing retained remotely; there is no remote copy.
- Reject: keeps history, excludes injection.
- Redaction: regex defense-in-depth, **not a guarantee**. DB file `0600`
  in `0700` dir. Treat DB as sensitive.
- Export/eval: `0600`, never dumped to transcript.

## Eval

`/punkyou eval` and `node evaluate.ts`: same deterministic replay over
`eval/fixtures.json`. Gate cases + seeded injection cases, including
contradiction override cases and memory-off baseline. Zero model calls,
zero network. Metrics computed at runtime, written to agent-dir
`punkyou-eval.json`. No sample scores quoted.

Eval tests fixtures/determinism. It does not measure whether
personalization improves responses.

## Dev

```sh
npm run typecheck
npm test
node evaluate.ts
```

Node 22.19+. Store opens lazily at `session_start`; factory does no I/O.
Unopenable store: warning at session start, capture/injection off,
`/punkyou status` reports unavailable. No in-memory fallback.

Upgrading from the Hindsight version: `outbox`/`deletions` tables are
dropped on open; records, revisions, evidence, turns carry over. Rename
config/env: `pi-user-learning.json` -> `punkyou.json`,
`USER_LEARNING_*`/`HINDSIGHT_IGNORE` are gone, use `PUNKYOU_*`.
