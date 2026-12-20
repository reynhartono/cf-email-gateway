#!/usr/bin/env node
/**
 * Backfill decoded headers for legacy `inbound_messages` rows (Q44).
 *
 * Rows ingested before migration `0004` hold the raw RFC 2047 Subject and
 * have `subject_decoded_at IS NULL`. This one-shot operator script
 * re-derives the decoded `subject` and `mime_from` and stamps
 * `subject_decoded_at`, selecting strictly `WHERE subject_decoded_at
 * IS NULL` so re-runs are idempotent and resumable after interruption.
 *
 * Sources per row:
 * - With an R2 archive object (`r2_key`): Subject + MIME From are decoded
 *   from the raw message headers (source of truth).
 * - Without one: Subject is decoded from the stored value alone;
 *   `mime_from` stays NULL (it was never stored) and is reported.
 *
 * Safety: dry-run by default. `--apply` is required to write. Updates are
 * guarded with `AND subject_decoded_at IS NULL` so a concurrent writer
 * can never be overwritten. The API token comes from the environment
 * only (`CLOUDFLARE_API_TOKEN`), never from the command line.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… D1_DATABASE_ID=<uuid> \
 *     node scripts/backfill-decoded-headers.mjs [--apply]
 *       [--account <id>] [--database <uuid>] [--bucket <name>]
 *       [--batch-size N] [--concurrency N] [--limit N]
 */

import { pathToFileURL } from "node:url";
import { decodeMimeWords, getHeader } from "../src/util.js";

export const SELECT_SQL =
  "SELECT id, subject, r2_key, received_at FROM inbound_messages " +
  "WHERE subject_decoded_at IS NULL " +
  "AND (received_at > ? OR (received_at = ? AND id > ?)) " +
  "ORDER BY received_at ASC, id ASC LIMIT ?";

export const UPDATE_SQL =
  "UPDATE inbound_messages " +
  "SET subject = ?, mime_from = ?, subject_decoded_at = ? " +
  "WHERE id = ? AND subject_decoded_at IS NULL";

const DEFAULTS = {
  apply: false,
  batchSize: 100,
  concurrency: 8,
  limit: Infinity,
  bucket: "cf-email-gateway",
};

/**
 * Parse CLI args. Env fallbacks: CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID,
 * R2_ARCHIVE_BUCKET. Token is env-only, handled by main().
 * Throws on unknown flags / bad values.
 */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, accountId: "", databaseId: "" };
  const args = [...argv];
  const valueAfter = (flag) => {
    const v = args.shift();
    if (v == null) throw new Error(`${flag} requires a value`);
    return v;
  };
  const intAfter = (flag) => {
    const n = Number.parseInt(valueAfter(flag), 10);
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`${flag} requires a positive integer`);
    }
    return n;
  };
  while (args.length) {
    const arg = args.shift();
    switch (arg) {
      case "--apply":
        opts.apply = true;
        break;
      case "--account":
        opts.accountId = valueAfter(arg);
        break;
      case "--database":
        opts.databaseId = valueAfter(arg);
        break;
      case "--bucket":
        opts.bucket = valueAfter(arg);
        break;
      case "--batch-size":
        opts.batchSize = intAfter(arg);
        break;
      case "--concurrency":
        opts.concurrency = intAfter(arg);
        break;
      case "--limit":
        opts.limit = intAfter(arg);
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  opts.accountId = opts.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || "";
  opts.databaseId = opts.databaseId || process.env.D1_DATABASE_ID || "";
  opts.bucket =
    opts.bucket === DEFAULTS.bucket
      ? process.env.R2_ARCHIVE_BUCKET || opts.bucket
      : opts.bucket;
  return opts;
}

/**
 * Plan one row's backfill values.
 * rawText = archived message text, or null for stored-value-only decode.
 */
export function planBackfillRow(row, rawText) {
  if (rawText != null) {
    return {
      id: row.id,
      subject: decodeMimeWords(
        getHeader(rawText, "subject") || row.subject || "",
      ),
      mime_from: decodeMimeWords(getHeader(rawText, "from") || "") || null,
      source: "r2",
    };
  }
  return {
    id: row.id,
    subject: decodeMimeWords(row.subject || ""),
    mime_from: null,
    source: "stored",
  };
}

/**
 * Run the backfill against the Cloudflare REST API.
 * fetchFn is injectable for tests; production passes global fetch.
 */
export async function runBackfill({
  fetchFn,
  token,
  accountId,
  databaseId,
  bucket,
  apply,
  batchSize = DEFAULTS.batchSize,
  concurrency = DEFAULTS.concurrency,
  limit = DEFAULTS.limit,
  now = Date.now(),
  log = () => {},
}) {
  const api = `https://api.cloudflare.com/client/v4/accounts/${accountId}`;

  async function cfJson(path, init = {}) {
    const res = await fetchFn(`${api}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    });
    const payload = await res.json().catch(() => null);
    if (!res.ok || !payload?.success) {
      const msg =
        payload?.errors?.[0]?.message || `Cloudflare API HTTP ${res.status}`;
      throw new Error(`${init.method || "GET"} ${path} failed: ${msg}`);
    }
    return payload;
  }

  async function d1Query(sql, params) {
    const payload = await cfJson(`/d1/database/${databaseId}/query`, {
      method: "POST",
      body: JSON.stringify({ sql, params }),
    });
    return payload.result?.[0]?.results || [];
  }

  async function getObjectText(key) {
    const enc = encodeURIComponent(key);
    const res = await fetchFn(`${api}/r2/buckets/${bucket}/objects/${enc}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`R2 GET ${key} failed: HTTP ${res.status}`);
    }
    return res.text();
  }

  const summary = {
    mode: apply ? "apply" : "dry-run",
    selected: 0,
    planned: 0,
    updated: 0,
    unarchived: 0,
    errors: [],
  };

  let afterTs = -1;
  let afterId = "";
  while (summary.selected < limit) {
    const want = Math.min(batchSize, limit - summary.selected);
    const rows = await d1Query(SELECT_SQL, [afterTs, afterTs, afterId, want]);
    if (!rows.length) break;

    for (let i = 0; i < rows.length; i += concurrency) {
      const chunk = rows.slice(i, i + concurrency);
      await Promise.all(
        chunk.map(async (row) => {
          try {
            const rawText = row.r2_key
              ? await getObjectText(row.r2_key)
              : null;
            const plan = planBackfillRow(row, rawText);
            if (plan.source === "stored") summary.unarchived += 1;
            summary.planned += 1;
            if (apply) {
              await d1Query(UPDATE_SQL, [
                plan.subject,
                plan.mime_from,
                now,
                plan.id,
              ]);
              summary.updated += 1;
            }
          } catch (e) {
            summary.errors.push({
              id: row.id,
              error: String(e?.message || e),
            });
          }
        }),
      );
    }

    summary.selected += rows.length;
    const last = rows[rows.length - 1];
    afterTs = last.received_at;
    afterId = last.id;
    log(
      `selected=${summary.selected} planned=${summary.planned} ` +
        `updated=${summary.updated} unarchived=${summary.unarchived} ` +
        `errors=${summary.errors.length}`,
    );
    if (rows.length < want) break;
  }

  return summary;
}

const USAGE = `Usage: node scripts/backfill-decoded-headers.mjs [--apply] [options]

One-shot backfill of decoded Subject / mime_from for legacy rows
(subject_decoded_at IS NULL). Dry-run unless --apply is given.

Required env: CLOUDFLARE_API_TOKEN, plus account + database via flags
or env (CLOUDFLARE_ACCOUNT_ID, D1_DATABASE_ID).

  --account <id>        Cloudflare account id
  --database <uuid>     D1 database id
  --bucket <name>       R2 archive bucket (default: cf-email-gateway, env R2_ARCHIVE_BUCKET)
  --batch-size <n>      rows per select (default 100)
  --concurrency <n>     parallel row fetches/updates (default 8)
  --limit <n>           max rows this run
  --apply               write updates (default: dry-run)`;

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    console.error(`${e?.message || e}\n\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const token = process.env.CLOUDFLARE_API_TOKEN || "";
  const missing = [];
  if (!token) missing.push("CLOUDFLARE_API_TOKEN (env)");
  if (!opts.accountId) missing.push("--account / CLOUDFLARE_ACCOUNT_ID");
  if (!opts.databaseId) missing.push("--database / D1_DATABASE_ID");
  if (missing.length) {
    console.error(`missing required: ${missing.join(", ")}\n\n${USAGE}`);
    return 2;
  }

  console.log(
    `backfill-decoded-headers: mode=${opts.apply ? "APPLY" : "dry-run"} ` +
      `bucket=${opts.bucket} batch=${opts.batchSize} ` +
      `concurrency=${opts.concurrency} limit=${opts.limit}`,
  );
  const summary = await runBackfill({
    fetchFn: fetch,
    token,
    accountId: opts.accountId,
    databaseId: opts.databaseId,
    bucket: opts.bucket,
    apply: opts.apply,
    batchSize: opts.batchSize,
    concurrency: opts.concurrency,
    limit: opts.limit,
    log: (line) => console.log(line),
  });
  console.log(
    `done: selected=${summary.selected} planned=${summary.planned} ` +
      `updated=${summary.updated} unarchived(subject-only)=${summary.unarchived} ` +
      `errors=${summary.errors.length}`,
  );
  for (const err of summary.errors.slice(0, 20)) {
    console.error(`  error id=${err.id}: ${err.error}`);
  }
  if (summary.errors.length > 20) {
    console.error(`  ... and ${summary.errors.length - 20} more errors`);
  }
  return summary.errors.length ? 1 : 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  process.exit(await main(process.argv.slice(2)));
}
