# punkyou

Opt-in user learning for pi. Captures redacted turns, extracts durable
facts in the background, stores them in SQLite, projects them to a
dedicated Hindsight bank, injects relevant records into later turns.

Current instructions override stored records. The injected block says so.

**Off until `/punkyou optin`.** Fresh DB: `learning_enabled=0`. Upgrading
from the draft: opt in again. Draft Hindsight documents are not migrated.

Live Hindsight is **unverified** (HTTP 402 reported). Until fixed, outbox
rows may sit `pending` with `HTTP 402 ...` in `/punkyou status`. `accepted`
is unconfirmed. Only GET-verified rows are `completed`. Local learning
and injection do not depend on Hindsight.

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
  REC --> OUT["Outbox"]
  OUT --> HS["Hindsight bank: punkyou"]
  REC --> INJ["Select + render block"]
  INJ --> CTX["context hook: prepend message"]
  CTX --> LLM["LLM call (current instructions win)"]
  CMD["/punkyou commands"] --> REC
  CMD --> W
```

## Pipeline

1. **Capture.** Settled turn -> redacted prompt+reply stored in SQLite.
   Redact before truncation. `#nomem`/`#skip` prompts never captured.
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
4. **Project.** Active revisions queue Hindsight retains in the outbox.
   Stable `document_id` per lineage. Kind/provenance in metadata/tags,
   never top-level. 202/submitted = `accepted`, completed only after GET
   verifies content. Backoff, `dead` after 8 attempts. `/punkyou retry`
   revives.
5. **Inject.** Active in-scope records ranked: standing
   user-stated/user-confirmed preferences/corrections first, then prompt
   token overlap. Capped by records and chars; whole records only.
   Inferred needs `allow_inference`. Hypotheses need `apply_hypotheses`.
   Never reads Hindsight.

## Commands

| Command | Effect |
|---|---|
| `/punkyou`, `/punkyou session` | Process pending turns, drain outbox, report counts |
| `/punkyou status` | Flags, counts, last outbox error, bank, API origin. Never the key |
| `/punkyou show ID` | Record detail: revisions, evidence, scope, expiry, document, outbox |
| `/punkyou confirm ID` | Latest revision -> `user-confirmed`; activates held hypotheses |
| `/punkyou correct ID VALUE` | Append user correction revision |
| `/punkyou reject ID` | Reject; exclude from injection; queue remote delete |
| `/punkyou forget ID` | Confirm; hard-delete locally; queue remote delete |
| `/punkyou forget-all` | Confirm; delete all records; queue remote deletes |
| `/punkyou pause`, `/punkyou resume` | Stop/resume capture+injection. Persisted |
| `/punkyou optin` | Enable. Second dialog optionally allows inference |
| `/punkyou optout` | Disable. Records kept |
| `/punkyou hypotheses` | Hypotheses + inferred style, with evidence counts |
| `/punkyou why ID` | Last injections of a record |
| `/punkyou export` | Write agent-dir export JSON, mode `0600` |
| `/punkyou retry` | Reset failed turns/outbox, process now |
| `/punkyou eval` | Offline replay eval; write report JSON, mode `0600` |

Ambiguous ID prefixes are rejected, never guessed.

## Config

Precedence: process env, then global file, then pi-hindsight fallback
(env files parts for URL/key). Global file:
`$PI_CODING_AGENT_DIR/punkyou.json` (default `~/.pi/agent/`).

Repo-local `.pi/punkyou.json`: only `bank`, `learn_model`,
`max_turns`, `debug`, `temporary_days`, `shutdown_budget_ms`,
`inject_max_records`, `inject_max_chars`. Never `api_url`, `api_key`,
`disabled`.

`HINDSIGHT_IGNORE=1` or `PUNKYOU_DISABLED=1|true`: env disable,
applied after all files. Files cannot clear it. Only `/punkyou` registers.

Invalid `api_url` (unparseable, not http/https, embedded credentials):
config error, learning off.

| Key | Default |
|---|---|
| `api_url` | `http://hindsight.lab` |
| `api_key` | env/files |
| `bank` | `punkyou` |
| `learn_model` | active session model (`provider/modelId`) |
| `max_turns` | `10` |
| `debug` | `false`; log: agent-dir `punkyou.log` |
| `temporary_days` | `7` |
| `shutdown_budget_ms` | `10000` |
| `inject_max_records` | `8` |
| `inject_max_chars` | `2000` |
| `turn_char_limit` | `2000` |
| `PUNKYOU_DB` env | agent-dir `punkyou.db` |

Env: `PUNKYOU_API_URL`, `PUNKYOU_API_KEY`,
`PUNKYOU_BANK`, `PUNKYOU_MODEL`, `PUNKYOU_DISABLED`,
`HINDSIGHT_IGNORE`, `PUNKYOU_DB`.

Bank: keep dedicated `punkyou`. pi-hindsight recalls `hermes` into
every session, no tag filter, no dedup: shared bank = double injection.
`bank: "hermes"` triggers a status warning.

## Privacy, deletion

- Forget: hard-deletes record/revisions/evidence in one transaction.
  Keeps only `document_id` in deletions ledger. Remote DELETE queued;
  ledger stays `pending`/`failed` until Hindsight confirms.
- Reject: keeps history, excludes injection, queues remote delete.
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

## Unverified

- Live Hindsight retain/recall/delete (HTTP 402 reported).
- Server overwrite on re-POST of same `document_id`. Design does not
  depend on it: SQLite canonical, injection never reads Hindsight,
  GET-verify detects mismatch and retries.
