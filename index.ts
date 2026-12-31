/**
 * punkyou — opt-in constant user learning for pi.
 *
 * Pipeline: durable capture (redacted turns in SQLite) -> background worker
 * (model extraction + deterministic provenance gates) -> transactional
 * records/revisions/evidence in SQLite -> scoped injection into later
 * turns. SQLite is the only store. Learning is OFF until /punkyou optin.
 * PUNKYOU_DISABLED env disable wins over every file.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentDir, resolveConfig } from "./config.ts";
import type { PunkyouConfig } from "./config.ts";
import { Store } from "./store.ts";
import type { RecordDetail } from "./store.ts";
import { extractCandidates, ExtractionError } from "./learning.ts";
import type { ModelCaller } from "./learning.ts";
import { recordInjections, renderBlock, selectForInjection } from "./inject.ts";
import { evaluate } from "./evaluate.ts";
import { redact } from "./redact.ts";

const USAGE =
  "usage: /punkyou [session|status|show|confirm|correct|reject|forget|forget-all|pause|resume|optin|optout|review|hypotheses|why|export|retry|eval]";

function hasOptOutTag(prompt: string): boolean {
  return /^\s*#(?:nomem|skip)(?=\s|$)/i.test(prompt);
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block && typeof block === "object" && "type" in block && "text" in block) {
        const typed = block as { type?: unknown; text?: unknown };
        if (typed.type === "text" && typeof typed.text === "string") parts.push(typed.text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function assistantTextFromMessages(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object" || !("role" in message)) continue;
    const typed = message as { role?: unknown; content?: unknown };
    if (typed.role !== "assistant") continue;
    const text = textFromContent(typed.content);
    if (text.trim()) return text;
  }
  return "";
}

function lastUserPrompt(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object" || !("role" in message)) continue;
    const typed = message as { role?: unknown; content?: unknown };
    if (typed.role !== "user") continue;
    const text = textFromContent(typed.content);
    if (text.trim()) return text;
  }
  return "";
}

function registerLearnOnly(pi: ExtensionAPI, message: string): void {
  pi.registerCommand("punkyou", {
    description: "punkyou (unavailable)",
    handler: async (_args, ctx) => {
      ctx.ui.notify(message, "warning");
    },
  });
}

interface WorkerSummary {
  kept: number;
  duplicates: number;
  held: number;
  dropped: number;
  batches: number;
}

export default function punkyouExtension(pi: ExtensionAPI) {
  const config: PunkyouConfig = resolveConfig();
  if (config.envDisabled) {
    registerLearnOnly(pi, "punkyou disabled by environment (PUNKYOU_DISABLED). Learning is off.");
    return;
  }
  const store = new Store(config.db_path, { turnCharLimit: config.turn_char_limit });
  let storeClosed = false;
  let storeUnavailable = false;
  let pendingTurnId: string | undefined;
  let pendingSeq: number | undefined;
  let pendingAssistant: string | undefined;
  let lastPrompt = "";
  let workerPromise: Promise<WorkerSummary> | undefined;
  let activeWorkerController: AbortController | undefined;
  let lastCtx: ExtensionContext | undefined;

  const log = (message: string) => {
    if (!config.debug) return;
    try {
      appendFileSync(join(agentDir(), "punkyou.log"), new Date().toISOString() + " " + redact(message) + "\n");
    } catch {
      // debug logging must never throw
    }
  };

  const canCapture = (): boolean => {
    if (storeClosed || storeUnavailable || config.disabled) return false;
    const settings = store.getSettings();
    return settings.learning_enabled === "1" && settings.paused !== "1";
  };

  const sessionIdOf = (ctx: ExtensionContext): string => {
    try {
      return ctx.sessionManager.getSessionId() || "unknown-session";
    } catch {
      return "unknown-session";
    }
  };

  const modelCallerFor = (ctx: ExtensionContext): ModelCaller => {
    return async (systemPrompt: string, transcript: string, signal?: AbortSignal) => {
      let model = ctx.model;
      if (config.learn_model) {
        const slash = config.learn_model.lastIndexOf("/");
        if (slash > 0) {
          const found = ctx.modelRegistry.find(config.learn_model.slice(0, slash), config.learn_model.slice(slash + 1));
          if (found) model = found;
        }
      }
      if (!model) throw new ExtractionError("No model available for extraction.");
      const message = await ctx.modelRegistry.complete(
        model,
        {
          systemPrompt,
          messages: [{ role: "user", content: transcript, timestamp: Date.now() }],
        },
        signal ? { signal } : undefined,
      );
      return textFromContent(message.content);
    };
  };

  const runWorker = (ctx: ExtensionContext, signal?: AbortSignal): Promise<WorkerSummary> => {
    lastCtx = ctx;
    const linkSignal = (source: AbortSignal, target: AbortController): (() => void) => {
      if (source.aborted) {
        target.abort();
        return () => undefined;
      }
      const onAbort = () => target.abort();
      source.addEventListener("abort", onAbort, { once: true });
      return () => source.removeEventListener("abort", onAbort);
    };
    if (workerPromise) {
      if (signal && activeWorkerController) linkSignal(signal, activeWorkerController);
      return workerPromise;
    }
    const controller = new AbortController();
    activeWorkerController = controller;
    let unlink: () => void = () => undefined;
    if (signal) unlink = linkSignal(signal, controller);
    const promise = (async (): Promise<WorkerSummary> => {
      const summary: WorkerSummary = { kept: 0, duplicates: 0, held: 0, dropped: 0, batches: 0 };
      try {
        while (true) {
          if (controller.signal.aborted) break;
          if (storeClosed) break;
          const batch = store.claimBatch(config.max_turns);
          if (batch.length === 0) break;
          summary.batches++;
          const ids = batch.map((turn) => turn.turn_id);
          try {
            const settings = store.getSettings();
            const classified = await extractCandidates(
              modelCallerFor(ctx),
              batch.map((turn) => ({ turn_id: turn.turn_id, session_id: turn.session_id, prompt: turn.prompt, assistant: turn.assistant })),
              { allowInference: settings.allow_inference === "1", temporaryDays: config.temporary_days },
              controller.signal,
            );
            // Shutdown may have closed the store while a signal-ignoring
            // provider was still running; leave the batch recoverable on
            // next startup (recoverProcessing) instead of touching a
            // closed database.
            if (storeClosed) break;
            const outcomes = store.applyCandidates(classified, ids, {
              cwd: ctx.cwd,
              allowInference: settings.allow_inference === "1",
            });
            for (const outcome of outcomes) {
              if (outcome.outcome === "created" || outcome.outcome === "revised") summary.kept++;
              else if (outcome.outcome === "duplicate") summary.duplicates++;
              else if (outcome.outcome === "held-candidate") summary.held++;
              else summary.dropped++;
            }
            store.markTurnsDone(ids);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (storeClosed) {
              // Batch stays recoverable via recoverProcessing on next startup.
              log("worker batch aborted at shutdown: " + message);
            } else if (controller.signal.aborted) {
              store.releaseBatch(ids);
            } else {
              store.markTurnsFailed(ids, message);
              log("worker batch failed: " + message);
            }
            if (controller.signal.aborted) break;
            // Backoff governs retry of the failed batch; stop this run.
            break;
          }
        }
      } finally {
        unlink();
        if (activeWorkerController === controller) activeWorkerController = undefined;
      }
      return summary;
    })();
    workerPromise = promise;
    const clearWorkerSlot = () => {
      if (workerPromise === promise) workerPromise = undefined;
    };
    void promise.then(clearWorkerSlot, clearWorkerSlot);
    return promise;
  };

  const kickWorker = (ctx: ExtensionContext): void => {
    void runWorker(ctx).catch((error: unknown) => {
      log("worker failed: " + (error instanceof Error ? error.message : String(error)));
    });
  };

  const refreshStatus = (ctx: ExtensionContext): void => {
    try {
      const settings = store.getSettings();
      if (settings.paused === "1") ctx.ui.setStatus("punkyou", "punkyou paused");
      else if (settings.learning_enabled !== "1") ctx.ui.setStatus("punkyou", "punkyou opted out");
      else ctx.ui.setStatus("punkyou", undefined);
    } catch {
      // status is cosmetic
    }
  };

  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return;
    lastPrompt = event.prompt;
    lastCtx = ctx;
    // A new prompt superseding an unsettled run must not lose the previous
    // captured turn (it may carry a correction): complete it with whatever
    // assistant text arrived (possibly none) instead of deleting it.
    if (pendingTurnId && !storeClosed) {
      store.completeTurn(pendingTurnId, pendingAssistant ?? "");
      pendingAssistant = undefined;
    }
    if (!canCapture() || hasOptOutTag(event.prompt)) {
      pendingTurnId = undefined;
      pendingSeq = undefined;
      return;
    }
    const turn = store.insertTurn(sessionIdOf(ctx), event.prompt);
    pendingTurnId = turn.turn_id;
    pendingSeq = turn.seq;
  });

  pi.on("agent_end", async (event) => {
    const text = assistantTextFromMessages(event.messages);
    if (text.trim()) pendingAssistant = text;
  });

  // Fallback: AgentEndEvent.messages present in 1.12.0 typings; turn_end
  // covers runtimes where it is absent. Only fills an empty slot.
  pi.on("turn_end", async (event) => {
    if (pendingAssistant && pendingAssistant.trim()) return;
    const text = assistantTextFromMessages([event.message]);
    if (text.trim()) pendingAssistant = text;
  });

  pi.on("agent_settled", async (event, ctx) => {
    lastCtx = ctx;
    // Preserve the captured turn even when the run aborted (event.aborted)
    // or no assistant text arrived: a correction often lives in the user
    // prompt itself, and deleting the turn on abort loses it. Prompt-only
    // turns still extract user-stated candidates from prompt quotes.
    void event.aborted;
    if (!pendingTurnId) {
      pendingAssistant = undefined;
      return;
    }
    const turnId = pendingTurnId;
    const assistant = pendingAssistant ?? "";
    pendingTurnId = undefined;
    pendingSeq = undefined;
    pendingAssistant = undefined;
    if (storeClosed) return;
    store.completeTurn(turnId, assistant);
    kickWorker(ctx);
  });

  pi.on("context", async (event, ctx) => {
    lastCtx = ctx;
    if (!canCapture()) return;
    const prompt = lastUserPrompt(event.messages) || lastPrompt || "";
    const selected = selectForInjection(store, {
      cwd: ctx.cwd,
      prompt,
      maxRecords: config.inject_max_records,
      maxChars: config.inject_max_chars,
    });
    if (selected.length === 0) return;
    const block = renderBlock(selected);
    const turnSeq = pendingSeq ?? store.maxSeq(sessionIdOf(ctx));
    recordInjections(store, selected, turnSeq);
    const custom = {
      role: "custom",
      customType: "punkyou",
      content: block,
      display: false,
      timestamp: Date.now(),
    };
    // Insert immediately before the last user message, not at position 0:
    // the history prefix before that point stays byte-identical across
    // turns, so provider prefix caching survives selection changes. Only
    // the new suffix (block + current prompt) is uncached.
    let insertAt = event.messages.length;
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const message: unknown = event.messages[i];
      if (message && typeof message === "object" && "role" in message && message.role === "user") {
        insertAt = i;
        break;
      }
    }
    const typedCustom = custom as unknown as (typeof event.messages)[number];
    const messages = [...event.messages.slice(0, insertAt), typedCustom, ...event.messages.slice(insertAt)];
    return { messages };
  });

  pi.on("session_start", async (_event, ctx) => {
    lastCtx = ctx;
    if (storeClosed || storeUnavailable) return;
    try {
      store.open();
    } catch (error) {
      storeUnavailable = true;
      ctx.ui.notify(
        "punkyou: SQLite store unavailable on this runtime or failed to open: " +
          (error instanceof Error ? error.message : String(error)),
        "warning",
      );
      return;
    }
    store.recoverProcessing();
    kickWorker(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    lastCtx = ctx;
    if (storeClosed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
      activeWorkerController?.abort();
    }, config.shutdown_budget_ms);
    timer.unref?.();
    const work = runWorker(ctx, controller.signal);
    // Bound shutdown by the budget itself, not only by abort signals: a
    // provider that ignores cancellation must not hang shutdown. Whatever
    // is still processing stays recoverable via recoverProcessing.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      deadlineTimer = setTimeout(resolve, config.shutdown_budget_ms);
      deadlineTimer.unref?.();
    });
    try {
      await Promise.race([work, deadline]);
    } catch (error) {
      log("session_shutdown failed: " + (error instanceof Error ? error.message : String(error)));
    } finally {
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
      storeClosed = true;
      store.close();
    }
  });

  const detailText = (detail: RecordDetail): string => {
    const lines: string[] = [];
    lines.push("Record " + detail.id);
    lines.push("short_id: " + detail.id.slice(0, 8));
    lines.push("kind: " + detail.kind + "  status: " + detail.status);
    lines.push("scope: " + (detail.scope_key === "global" ? "global" : "this project (" + detail.scope_key + ")"));
    lines.push("subject_key: " + detail.subject_key + "  relation_key: " + detail.relation_key);
    lines.push("supporting_evidence: " + detail.supporting + "  contrary_evidence: " + detail.contrary);
    lines.push("");
    lines.push("Revisions:");
    for (const revision of detail.revisions) {
      lines.push(
        "- rev" + revision.revision_no + " [" + revision.provenance + "/" + revision.actor + "] " + revision.content +
          " (subject=" + revision.subject + "; relation=" + revision.relation + "; value=" + revision.value + ")" +
          (revision.expires_at ? " expires=" + revision.expires_at : "") + " at=" + revision.created_at,
      );
    }
    lines.push("");
    lines.push("Evidence:");
    if (detail.evidence.length === 0) lines.push("- (none)");
    for (const item of detail.evidence) {
      lines.push("- [" + item.stance + "] " + item.quote + " (rev" + item.revision_no + ", turn=" + item.turn_id + ", at=" + item.created_at + ")");
    }
    return lines.join("\n");
  };

  const showDetail = async (ctx: ExtensionContext, idOrPrefix: string): Promise<void> => {
    const detail = store.getRecord(idOrPrefix);
    if (!detail) {
      ctx.ui.notify("no record matches id: " + idOrPrefix, "error");
      return;
    }
    await ctx.ui.editor("Record " + detail.id.slice(0, 8), detailText(detail));
  };

  const showCommand = async (ctx: ExtensionContext, idPrefix: string): Promise<void> => {
    if (idPrefix) {
      await showDetail(ctx, idPrefix);
      return;
    }
    const records = store.listRecords({}).filter((record) => record.status === "active" || record.status === "candidate");
    if (records.length === 0) {
      ctx.ui.notify("no active or candidate records", "info");
      return;
    }
    if (records.length === 1) {
      await showDetail(ctx, (records[0] as RecordDetail).id);
      return;
    }
    const labels = records.map((record) => {
      const current = record.current_revision;
      const subject = current ? current.subject : record.subject_key;
      const value = current ? current.value : "";
      const shortValue = value.length > 40 ? value.slice(0, 40) + "…" : value;
      return record.id.slice(0, 8) + " " + record.kind + " " + subject + ": " + shortValue;
    });
    const choice = await ctx.ui.select("Learned records", labels);
    if (!choice) return;
    const index = labels.indexOf(choice);
    if (index >= 0) await showDetail(ctx, (records[index] as RecordDetail).id);
  };

  const doExport = (ctx: ExtensionContext): void => {
    const records = store.exportAll();
    const path = join(agentDir(), "punkyou-export.json");
    const tmp = path + ".tmp-" + process.pid;
    writeFileSync(tmp, JSON.stringify({ exported_at: new Date().toISOString(), records }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, path);
    ctx.ui.notify("exported " + records.length + " record(s) to " + path, "info");
  };

  pi.registerCommand("punkyou", {
    description: "User learning: session/status/show/confirm/correct/reject/forget/pause/optin/optout/hypotheses/why/export/retry/eval",
    handler: async (args, ctx) => {
      lastCtx = ctx;
      const trimmed = args.trim();
      const parts = trimmed ? trimmed.split(/\s+/) : [];
      const sub = (parts[0] ?? "").toLowerCase();
      const idArg = parts[1] ?? "";
      try {
        if (storeUnavailable) {
          if (sub === "status") {
            ctx.ui.notify("punkyou status\nstore: unavailable (SQLite failed to open at session start)", "info");
          } else {
            ctx.ui.notify("punkyou unavailable: SQLite store failed to open", "warning");
          }
          return;
        }
        if (sub === "" || sub === "session") {
          const summary = await runWorker(ctx);
          if (storeClosed) {
            ctx.ui.notify("user learning store closed by shutdown; pending work remains recoverable on next session", "warning");
            return;
          }
          const counts = store.counts();
          ctx.ui.notify(
            "kept=" + summary.kept +
              " duplicates=" + summary.duplicates +
              " held=" + (counts.records.candidate ?? 0) +
              " pending=" + (counts.turns.pending ?? 0) +
              " failed=" + (counts.turns.failed ?? 0),
            "info",
          );
          return;
        }
        if (sub === "status") {
          const settings = store.getSettings();
          const counts = store.counts();
          const lines = [
            "punkyou status",
            "opt-in: " + (settings.learning_enabled === "1" ? "on" : "off (run /punkyou optin)"),
            "paused: " + settings.paused,
            "allow_inference: " + settings.allow_inference + "  apply_hypotheses: " + settings.apply_hypotheses,
            "env_disabled: " + config.envDisabled + "  file_disabled: " + config.disabled,
          ];
          lines.push(
            "turns: pending=" + (counts.turns.pending ?? 0) + " processing=" + (counts.turns.processing ?? 0) +
              " incomplete=" + (counts.turns.incomplete ?? 0) + " failed=" + (counts.turns.failed ?? 0) + " done=" + (counts.turns.done ?? 0),
          );
          lines.push(
            "records: active=" + (counts.records.active ?? 0) + " candidate=" + (counts.records.candidate ?? 0) +
              " rejected=" + (counts.records.rejected ?? 0) + " expired=" + (counts.records.expired ?? 0),
          );
          ctx.ui.notify(lines.join("\n"), "info");
          return;
        }
        if (sub === "show") { await showCommand(ctx, idArg); return; }
        if (sub === "confirm") {
          if (!idArg) { ctx.ui.notify("usage: /punkyou confirm " + USAGE, "error"); return; }
          const result = store.confirmRecord(idArg);
          ctx.ui.notify("confirmed " + result.recordId.slice(0, 8) + " rev" + result.revisionNo, "info");
          return;
        }
        if (sub === "correct") {
          const value = parts.slice(2).join(" ");
          if (!idArg || !value) { ctx.ui.notify("usage: /punkyou correct " + USAGE, "error"); return; }
          const result = store.correctRecord(idArg, value);
          ctx.ui.notify("corrected " + result.recordId.slice(0, 8) + " rev" + result.revisionNo, "info");
          return;
        }
        if (sub === "reject") {
          if (!idArg) { ctx.ui.notify("usage: /punkyou reject " + USAGE, "error"); return; }
          const result = store.rejectRecord(idArg);
          ctx.ui.notify("rejected " + result.recordId.slice(0, 8), "info");
          return;
        }
        if (sub === "forget") {
          if (!idArg) { ctx.ui.notify("usage: /punkyou forget " + USAGE, "error"); return; }
          const ok = await ctx.ui.confirm("Forget this record?", "Permanently delete the local record, revisions and evidence.");
          if (!ok) { ctx.ui.notify("forget cancelled", "info"); return; }
          const deleted = store.forgetRecord(idArg);
          ctx.ui.notify("local: deleted " + deleted + " record(s)", "info");
          return;
        }
        if (sub === "forget-all") {
          const ok = await ctx.ui.confirm("Forget all records?", "Permanently delete ALL local learned records.");
          if (!ok) { ctx.ui.notify("forget cancelled", "info"); return; }
          const deleted = store.forgetAll();
          ctx.ui.notify("local: deleted " + deleted + " record(s)", "info");
          return;
        }
        if (sub === "pause") {
          store.setSetting("paused", "1");
          refreshStatus(ctx);
          ctx.ui.notify("user learning paused", "info");
          return;
        }
        if (sub === "resume") {
          store.setSetting("paused", "0");
          refreshStatus(ctx);
          ctx.ui.notify("user learning resumed", "info");
          return;
        }
        if (sub === "optin") {
          const ok = await ctx.ui.confirm(
            "Enable user learning?",
            "Capture redacted turns, store durable preferences/decisions in a local SQLite profile, and inject relevant records into later prompts. Pause, opt out, export or forget at any time.",
          );
          if (!ok) { ctx.ui.notify("user learning remains off", "info"); return; }
          store.setSetting("learning_enabled", "1");
          const inferred = await ctx.ui.confirm(
            "Allow inferred hypotheses?",
            "Also store inferred trait/style hypotheses? They stay tentative, need repeated evidence or your confirmation, and are not injected unless you separately enable applying hypotheses.",
          );
          if (inferred) store.setSetting("allow_inference", "1");
          refreshStatus(ctx);
          ctx.ui.notify("user learning enabled" + (inferred ? " (inferred hypotheses allowed)" : " (inferred hypotheses off)"), "info");
          return;
        }
        if (sub === "optout") {
          store.setSetting("learning_enabled", "0");
          refreshStatus(ctx);
          ctx.ui.notify("user learning opted out (records kept; use forget to delete)", "info");
          return;
        }
        if (sub === "review") {
          const rankOf = (record: RecordDetail): number => (record.status === "candidate" ? 0 : 1);
          const queue = store
            .listRecords({})
            .filter((record) => {
              if (record.status !== "active" && record.status !== "candidate") return false;
              const current = record.current_revision;
              return current !== null && current.provenance !== "user-confirmed";
            })
            .sort((a, b) => {
              if (rankOf(a) !== rankOf(b)) return rankOf(a) - rankOf(b);
              if (a.supporting !== b.supporting) return a.supporting - b.supporting;
              if (a.updated_at === b.updated_at) return 0;
              return a.updated_at > b.updated_at ? 1 : -1;
            });
          const limitRaw = Number.parseInt(parts[1] ?? "", 10);
          const limited = Number.isFinite(limitRaw) && limitRaw > 0 ? queue.slice(0, limitRaw) : queue;
          if (limited.length === 0) {
            ctx.ui.notify("nothing to review: no unconfirmed records", "info");
            return;
          }
          let kept = 0;
          let rejected = 0;
          let corrected = 0;
          let skipped = 0;
          let errors = 0;
          let processed = 0;
          for (const record of limited) {
            processed++;
            const current = record.current_revision;
            const subject = current ? current.subject : record.subject_key;
            await ctx.ui.editor("Review " + processed + "/" + limited.length + " · " + subject, detailText(record));
            const choice = await ctx.ui.select("Keep this record?", ["keep", "reject", "correct", "skip", "stop"]);
            if (!choice || choice === "stop") {
              processed--;
              break;
            }
            try {
              if (choice === "keep") {
                store.confirmRecord(record.id);
                kept++;
              } else if (choice === "reject") {
                store.rejectRecord(record.id);
                rejected++;
              } else if (choice === "correct") {
                const value = await ctx.ui.input("Correct value", "new value for " + subject);
                if (value && value.trim()) {
                  store.correctRecord(record.id, value.trim());
                  corrected++;
                } else {
                  skipped++;
                }
              } else {
                skipped++;
              }
            } catch {
              errors++;
            }
          }
          ctx.ui.notify(
            "review: kept=" + kept + " rejected=" + rejected + " corrected=" + corrected +
              " skipped=" + skipped + " errors=" + errors + " remaining=" + (limited.length - processed),
            "info",
          );
          return;
        }
        if (sub === "hypotheses") {
          const records = store.listRecords({}).filter((record) => {
            if (record.status !== "active" && record.status !== "candidate") return false;
            if (record.kind === "hypothesis") return true;
            const current = record.current_revision;
            return record.kind === "style" && current !== null && current.provenance === "inferred";
          });
          if (records.length === 0) { ctx.ui.notify("no hypothesis records", "info"); return; }
          if (records.length === 1) { await showDetail(ctx, (records[0] as RecordDetail).id); return; }
          const labels = records.map((record) => {
            const current = record.current_revision;
            const subject = current ? current.subject : record.subject_key;
            return subject + " supporting=" + record.supporting + " contrary=" + record.contrary;
          });
          const choice = await ctx.ui.select("Hypothesis records", labels);
          if (!choice) return;
          const index = labels.indexOf(choice);
          if (index >= 0) await showDetail(ctx, (records[index] as RecordDetail).id);
          return;
        }
        if (sub === "why") {
          if (!idArg) { ctx.ui.notify("usage: /punkyou why " + USAGE, "error"); return; }
          const rows = store.listInjections(idArg, 5);
          if (rows.length === 0) { ctx.ui.notify("not applied yet: no injection recorded for " + idArg, "info"); return; }
          ctx.ui.notify(rows.map((row) => "turn_seq=" + row.turn_seq + " " + row.reason + " at=" + row.created_at).join("\n"), "info");
          return;
        }
        if (sub === "export") { doExport(ctx); return; }
        if (sub === "retry") {
          const turnsReset = store.resetFailedTurns();
          await runWorker(ctx);
          if (storeClosed) {
            ctx.ui.notify("user learning store closed by shutdown; pending work remains recoverable on next session", "warning");
            return;
          }
          const counts = store.counts();
          ctx.ui.notify(
            "retry: turns_reset=" + turnsReset +
              " pending=" + (counts.turns.pending ?? 0) + " failed=" + (counts.turns.failed ?? 0),
            "info",
          );
          return;
        }
        if (sub === "eval") {
          const reportPath = join(agentDir(), "punkyou-eval.json");
          const fixturesPath = join(dirname(fileURLToPath(import.meta.url)), "eval", "fixtures.json");
          const report = evaluate(store, fixturesPath, reportPath);
          ctx.ui.notify(
            "eval: gate " + report.gate_correct + "/" + report.gate_total +
              " injection " + report.injection_hits + "/" + report.injection_cases +
              " override-header " + report.override_header_present + "/" + report.override_cases +
              " model_calls=0 report=" + reportPath,
            "info",
          );
          return;
        }
        ctx.ui.notify(USAGE, "warning");
      } catch (error) {
        ctx.ui.notify("learn failed: " + (error instanceof Error ? error.message : String(error)), "error");
      }
    },
  });
}