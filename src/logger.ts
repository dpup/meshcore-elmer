/**
 * Bridge-side logger — one ISO-timestamped line per record on stderr, in
 * either human-readable **text** mode (dev) or structured **JSON** mode
 * (prod, for ingest into a log aggregator). Replaces the prior
 * scattered `process.stderr.write("meshcore-elmer: …\n")` calls so the
 * format flips with one env var (`ELMER_LOG_FORMAT`) rather than a
 * sed pass across every call site.
 *
 * ### Surface
 *
 * - {@link Logger.info} / {@link Logger.warn} / {@link Logger.error} —
 *   free-form messages (boot, config, lifecycle, unexpected exceptions).
 *   String-first ergonomics, structured envelope in JSON mode.
 * - {@link Logger.event} — recurring observability records the operator
 *   scans for ("a turn fired, here's what happened"). Carries a name and
 *   structured fields. Text mode renders as `name k=v k=v` with an
 *   optional `→ outcome` postfix; JSON mode emits the fields as native
 *   keys.
 * - {@link Logger.audit} — the §8.7 admin audit log. Always structured,
 *   always on its own `meshcore-elmer-audit` source channel so an
 *   operator (and downstream tooling) can split the safety-relevant
 *   record stream from runtime chatter without parsing it back.
 *
 * ### Format
 *
 * Text mode (default; human scanning) — the **prefix names the
 * record's topic** rather than the process. Events use their event
 * name (`window`, `tool`, `turn`, `ambient`, `inbound`, …); free-form
 * messages use the level (`info`, `warn`, `error`); audit uses
 * `audit`. The `meshcore-elmer:` source prefix from the prior format
 * is dropped — only one process emits on this stderr channel, and
 * the event name is more useful when scanning historical logs:
 *
 *     2026-06-01T15:24:00.123Z info: bridge running
 *     2026-06-01T15:24:00.456Z window: thread=channel:0 events=1 → turn
 *     2026-06-01T15:24:00.789Z warn: admin channel secret mismatch
 *     2026-06-01T15:24:01.000Z error: supervisor turn error: network down
 *     2026-06-01T15:24:01.500Z audit: {"command":"reboot",…}
 *
 * JSON mode (one record per line; downstream-parseable) — the
 * `source` envelope stays, since aggregators filter on it:
 *
 *     {"ts":"2026-06-01T15:24:00.123Z","source":"meshcore-elmer","level":"info","msg":"bridge running"}
 *     {"ts":"…","source":"meshcore-elmer","level":"info","event":"window","thread":"channel:0","events":1,"outcome":"turn"}
 *     {"ts":"…","source":"meshcore-elmer","level":"warn","msg":"admin channel secret mismatch"}
 *     {"ts":"…","source":"meshcore-elmer-audit","level":"info","command":"reboot",…}
 *
 * Audit records merge into the JSON envelope (the record's fields are
 * top-level keys, not nested under `record`) so a downstream consumer
 * filters on `source === "meshcore-elmer-audit"` and reads the fields
 * directly.
 *
 * ### Why a thin abstraction, not a third-party logger
 *
 * meshcore-elmer's prod sink is stderr (stdout is owned by the MCP
 * subprocess JSON-RPC framing — PRD §3 / §9.2). A library like `pino`
 * would add a dep, a transport layer, and a serializer config for one
 * sink + two formats. Sticking with `process.stderr.write(line + "\n")`
 * keeps the surface ~80 lines and inspectable.
 */

/** Log severity levels. The `event` and `audit` methods are implicitly info. */
export type LogLevel = "info" | "warn" | "error";

/** Output format — picked from `ELMER_LOG_FORMAT` at boot. */
export type LogFormat = "text" | "json";

/** Field value types we serialize cleanly into both text and JSON. */
export type LogFieldValue = string | number | boolean | null | undefined;

/** Structured field bag for {@link Logger.event}. */
export type LogFields = Record<string, LogFieldValue>;

/**
 * The bridge-side logger seam. Methods take strings (free-form), structured
 * field bags (events), or arbitrary records (audit). Each call emits exactly
 * one line on the configured sink — no buffering, no async, no transport
 * layer.
 */
export interface Logger {
  /** Free-form info message — boot, lifecycle, observed-but-expected state. */
  info(msg: string): void;
  /**
   * Free-form warning — recoverable misconfiguration or surprising-but-
   * non-fatal state (e.g. "admin channel secret mismatch", "prefilter
   * channel did not resolve").
   */
  warn(msg: string): void;
  /**
   * Free-form error with optional cause. `err` may be an `Error`, a
   * thrown unknown, or omitted; the renderer extracts a one-line
   * representation in text mode and an `err` field in JSON mode.
   */
  error(msg: string, err?: unknown): void;
  /**
   * Structured event — one named observability record with fields.
   * Convention: a recurring event class is given a stable `name`
   * (`"inbound"`, `"window"`, `"tool"`, `"turn"`, `"ambient"`,
   * `"confirm-auto-approve"`); fields are keyed consistently across
   * occurrences so JSON consumers can build dashboards / alerts.
   *
   * In text mode, a special `outcome` field is rendered as a `→ outcome`
   * postfix (matches the existing log style — "window thread=X
   * events=N → turn"); other fields render as space-separated
   * `key=value` pairs.
   */
  event(name: string, fields?: LogFields): void;
  /**
   * Admin audit record. Always emitted on the `meshcore-elmer-audit`
   * source channel (regardless of format) so downstream tooling can
   * split it cleanly from runtime chatter.
   */
  audit(record: Record<string, unknown>): void;
}

/** Inputs to {@link createLogger}. */
export interface CreateLoggerInputs {
  /** `"text"` (default) or `"json"`. */
  format: LogFormat;
  /**
   * Where each rendered line goes. Defaults to
   * `(line) => process.stderr.write(line + "\n")`. Tests inject an
   * array push so they can assert on the emitted lines.
   */
  sink?: (line: string) => void;
  /**
   * Timestamp source — the same injected `Clock` the rest of the
   * bridge uses (`SystemClock` in prod, `SimClock` in tests). The
   * logger calls `clock.now()` per line for the ISO-8601 prefix /
   * `ts` field; this keeps log timestamps consistent with the
   * conversation policy's coalescer / refractory timestamps and
   * lets virtual-time tests assert exact emitted lines.
   */
  clock: { now(): number };
  /**
   * The `source` label written into every record (text-mode prefix,
   * JSON-mode `source` field). Defaults to `"meshcore-elmer"`; the
   * audit-record source is always `"meshcore-elmer-audit"` regardless.
   */
  source?: string;
}

const DEFAULT_SOURCE = "meshcore-elmer";
const AUDIT_SOURCE = "meshcore-elmer-audit";

/**
 * Build a {@link Logger} bound to a format, sink, and clock. Pure
 * factory — no module-level state — so tests can construct one per
 * scenario.
 */
export function createLogger(inputs: CreateLoggerInputs): Logger {
  const sink =
    inputs.sink ??
    ((line: string): void => {
      process.stderr.write(line + "\n");
    });
  const clock = inputs.clock;
  const source = inputs.source ?? DEFAULT_SOURCE;
  const format = inputs.format;
  const ts = (): string => new Date(clock.now()).toISOString();

  const emit = (level: LogLevel, msg: string, err?: unknown): void => {
    if (format === "json") {
      const obj: Record<string, unknown> = {
        ts: ts(),
        source,
        level,
        msg,
      };
      if (err !== undefined) obj.err = errToString(err);
      sink(JSON.stringify(obj));
      return;
    }
    // Text mode: prefix is the level (`info` / `warn` / `error`) so a
    // tail-mode scanner sees the severity at column 1 after the
    // timestamp, no need to look for an uppercase WARNING/ERROR mid-
    // line. The process-source label lives in JSON mode only.
    const detail = err !== undefined ? `: ${errToString(err)}` : "";
    sink(`${ts()} ${level}: ${msg}${detail}`);
  };

  return {
    info(msg) {
      emit("info", msg);
    },
    warn(msg) {
      emit("warn", msg);
    },
    error(msg, err) {
      emit("error", msg, err);
    },
    event(name, fields) {
      if (format === "json") {
        const obj: Record<string, unknown> = {
          ts: ts(),
          source,
          level: "info",
          event: name,
        };
        if (fields !== undefined) {
          for (const [k, v] of Object.entries(fields)) {
            if (v === undefined) continue;
            obj[k] = v;
          }
        }
        sink(JSON.stringify(obj));
        return;
      }
      // Text mode: the event name is the topic prefix (`window:
      // thread=…`), not the process source. Reads more naturally and
      // makes "what kind of record is this" visible at column 1.
      sink(`${ts()} ${renderEventText(name, fields)}`);
    },
    audit(record) {
      if (format === "json") {
        // Spread the record first so the envelope's `ts` / `source` /
        // `level` win — admin audit records carry their own epoch-ms
        // `ts` field, which would otherwise clobber the ISO envelope ts.
        sink(
          JSON.stringify({
            ...record,
            ts: ts(),
            source: AUDIT_SOURCE,
            level: "info",
          }),
        );
        return;
      }
      // Text mode: `audit:` prefix (level-style) rather than the JSON
      // `source` channel name. The audit content is still JSON.
      sink(`${ts()} audit: ${JSON.stringify(record)}`);
    },
  };
}

/**
 * Text-mode event line. `outcome` is pulled to a `→ outcome` postfix
 * (the load-bearing readability cue — "window thread=X events=N →
 * turn"); other fields render as `key=value`, space-separated. Values
 * containing whitespace or `"` are JSON-quoted so the line round-trips
 * through a tokenizer.
 */
function renderEventText(name: string, fields: LogFields | undefined): string {
  const prefix = `${name}:`;
  if (fields === undefined) return prefix;
  let outcome: string | undefined;
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (k === "outcome") {
      outcome = String(v);
      continue;
    }
    pairs.push(`${k}=${renderValue(v)}`);
  }
  const body =
    pairs.length === 0 ? prefix : `${prefix} ${pairs.join(" ")}`;
  return outcome === undefined ? body : `${body} → ${outcome}`;
}

/**
 * Render a single field value for text mode. Strings with whitespace or
 * double-quotes get JSON-quoted (`{key}="value with spaces"`) so the
 * line is unambiguous to a downstream `awk`/`grep`. Numbers / booleans /
 * null pass through directly.
 */
function renderValue(v: Exclude<LogFieldValue, undefined>): string {
  if (v === null) return "null";
  if (typeof v !== "string") return String(v);
  if (v === "") return '""';
  if (/[\s"]/.test(v)) return JSON.stringify(v);
  return v;
}

/**
 * Stable one-line error representation. `Error.message` is preferred
 * (the actionable detail); falls back to `String(err)` for thrown
 * non-Error values. Stack traces are deliberately omitted from the
 * rendered line — they're noisy in tail mode and unhelpful in JSON
 * mode; an operator who needs the trace re-runs with a debugger.
 */
function errToString(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
