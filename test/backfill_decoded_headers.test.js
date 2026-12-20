import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  parseArgs,
  planBackfillRow,
  runBackfill,
} from "../scripts/backfill-decoded-headers.mjs";

const NOW = 1700000000000;
const ENCODED_SUBJECT = "=?UTF-8?B?WW91ciByZWNlaXB0IGlzIHJlYWR5?=";
const DECODED_SUBJECT = "Your receipt is ready";

function jsonOk(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

/** Stateful fake Cloudflare REST API: D1 query endpoint + R2 object GETs. */
function fakeCloud({ rows, objects }) {
  const state = { rows: rows.map((r) => ({ ...r })), updates: [] };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    if (u.includes("/r2/buckets/")) {
      const key = decodeURIComponent(u.split("/objects/")[1]);
      if (objects.has(key)) {
        return { ok: true, status: 200, text: async () => objects.get(key) };
      }
      return { ok: false, status: 404, text: async () => "not found" };
    }
    if (u.includes("/d1/database/")) {
      const { sql, params } = JSON.parse(init.body);
      if (sql.startsWith("SELECT")) {
        const [tsA, tsB, afterId, limit] = params;
        const results = state.rows
          .filter(
            (r) =>
              r.subject_decoded_at == null &&
              (r.received_at > tsA ||
                (r.received_at === tsB && r.id > afterId)),
          )
          .sort(
            (a, b) =>
              a.received_at - b.received_at || (a.id < b.id ? -1 : 1),
          )
          .slice(0, limit)
          .map((r) => ({
            id: r.id,
            subject: r.subject,
            r2_key: r.r2_key,
            received_at: r.received_at,
          }));
        return jsonOk({ success: true, result: [{ results }] });
      }
      if (sql.startsWith("UPDATE")) {
        const [subject, mime_from, ts, id] = params;
        const row = state.rows.find((r) => r.id === id);
        if (row && row.subject_decoded_at == null) {
          row.subject = subject;
          row.mime_from = mime_from;
          row.subject_decoded_at = ts;
          state.updates.push(id);
        }
        return jsonOk({ success: true, result: [{ results: [] }] });
      }
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return { state, fetchFn };
}

function makeFixture() {
  return fakeCloud({
    rows: [
      {
        id: "row-1",
        received_at: 100,
        r2_key: "raw/1.eml",
        subject: ENCODED_SUBJECT,
        mime_from: null,
        subject_decoded_at: null,
      },
      {
        id: "row-2",
        received_at: 200,
        r2_key: null,
        subject: "=?UTF-8?Q?Plain_Stored_Subject?=",
        mime_from: null,
        subject_decoded_at: null,
      },
      {
        id: "row-3",
        received_at: 300,
        r2_key: "raw/missing.eml",
        subject: ENCODED_SUBJECT,
        mime_from: null,
        subject_decoded_at: null,
      },
      {
        id: "row-4",
        received_at: 400,
        r2_key: "raw/1.eml",
        subject: "Already processed",
        mime_from: "Example Bank <alerts@example.com>",
        subject_decoded_at: 999,
      },
    ],
    objects: new Map([
      [
        "raw/1.eml",
        "From: =?UTF-8?B?RXhhbXBsZSBCYW5r?= <alerts@example.com>\r\n" +
          `Subject: ${ENCODED_SUBJECT}\r\n\r\nBody`,
      ],
    ]),
  });
}

function runOpts(fetchFn, extra = {}) {
  return {
    fetchFn,
    token: "test-token",
    accountId: "acc",
    databaseId: "db",
    bucket: "cf-email-gateway",
    apply: false,
    batchSize: 2,
    concurrency: 2,
    now: NOW,
    ...extra,
  };
}

describe("parseArgs", () => {
  it("defaults to dry-run with sane batching", () => {
    const opts = parseArgs(["--account", "acc", "--database", "db"]);
    assert.equal(opts.apply, false);
    assert.equal(opts.batchSize, 100);
    assert.equal(opts.concurrency, 8);
    assert.equal(opts.limit, Infinity);
    assert.equal(opts.accountId, "acc");
    assert.equal(opts.databaseId, "db");
  });

  it("parses --apply, --limit and rejects unknown flags", () => {
    const opts = parseArgs([
      "--apply",
      "--limit",
      "5",
      "--account",
      "acc",
      "--database",
      "db",
    ]);
    assert.equal(opts.apply, true);
    assert.equal(opts.limit, 5);
    assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
    assert.throws(() => parseArgs(["--limit", "0"]), /positive integer/);
    assert.throws(() => parseArgs(["--limit"]), /requires a value/);
  });

  it("env bucket fallback applies only without --bucket", () => {
    const saved = process.env.R2_ARCHIVE_BUCKET;
    try {
      process.env.R2_ARCHIVE_BUCKET = "env-bucket";
      assert.equal(parseArgs([]).bucket, "env-bucket");
      assert.equal(parseArgs(["--bucket", "flag-bucket"]).bucket, "flag-bucket");
      // Explicit flag wins even when it equals the built-in default name.
      assert.equal(
        parseArgs(["--bucket", "cf-email-gateway"]).bucket,
        "cf-email-gateway",
      );
    } finally {
      if (saved == null) delete process.env.R2_ARCHIVE_BUCKET;
      else process.env.R2_ARCHIVE_BUCKET = saved;
    }
  });
});

describe("planBackfillRow", () => {
  it("decodes subject + mime_from from raw R2 text", () => {
    const plan = planBackfillRow(
      { id: "row-1", subject: ENCODED_SUBJECT, r2_key: "raw/1.eml" },
      "From: =?UTF-8?B?RXhhbXBsZSBCYW5r?= <alerts@example.com>\r\n" +
        `Subject: ${ENCODED_SUBJECT}\r\n\r\nBody`,
    );
    assert.deepEqual(plan, {
      id: "row-1",
      subject: DECODED_SUBJECT,
      mime_from: "Example Bank <alerts@example.com>",
      source: "r2",
    });
  });

  it("decodes subject only from the stored value without raw text", () => {
    const plan = planBackfillRow(
      { id: "row-2", subject: "=?UTF-8?Q?Plain_Stored_Subject?=", r2_key: null },
      null,
    );
    assert.deepEqual(plan, {
      id: "row-2",
      subject: "Plain Stored Subject",
      mime_from: null,
      source: "stored",
    });
  });
});

describe("runBackfill", () => {
  it("dry-run plans everything and writes nothing", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(runOpts(fetchFn));
    assert.equal(summary.selected, 3);
    assert.equal(summary.planned, 2);
    assert.equal(summary.updated, 0);
    assert.equal(summary.unarchived, 1);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errors[0].id, "row-3");
    assert.deepEqual(state.updates, []);
    assert.ok(state.rows.every((r) => r.subject === ENCODED_SUBJECT || r.id === "row-2" || r.id === "row-4"));
    assert.equal(state.rows.find((r) => r.id === "row-1").subject_decoded_at, null);
  });

  it("--apply updates R2-backed and stored-only rows, leaves failures untouched", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(runOpts(fetchFn, { apply: true }));
    assert.equal(summary.selected, 3);
    assert.equal(summary.updated, 2);
    assert.equal(summary.errors.length, 1);
    assert.deepEqual([...state.updates].sort(), ["row-1", "row-2"]);

    const r1 = state.rows.find((r) => r.id === "row-1");
    assert.equal(r1.subject, DECODED_SUBJECT);
    assert.equal(r1.mime_from, "Example Bank <alerts@example.com>");
    assert.equal(r1.subject_decoded_at, NOW);

    const r2 = state.rows.find((r) => r.id === "row-2");
    assert.equal(r2.subject, "Plain Stored Subject");
    assert.equal(r2.mime_from, null);
    assert.equal(r2.subject_decoded_at, NOW);

    const r3 = state.rows.find((r) => r.id === "row-3");
    assert.equal(r3.subject, ENCODED_SUBJECT);
    assert.equal(r3.subject_decoded_at, null);

    const r4 = state.rows.find((r) => r.id === "row-4");
    assert.equal(r4.subject, "Already processed");
    assert.equal(r4.subject_decoded_at, 999);
  });

  it("is resumable: a second apply only retries the failed row", async () => {
    const { state, fetchFn } = makeFixture();
    await runBackfill(runOpts(fetchFn, { apply: true }));
    const again = await runBackfill(runOpts(fetchFn, { apply: true }));
    assert.equal(again.selected, 1);
    assert.equal(again.planned, 0);
    assert.equal(again.updated, 0);
    assert.equal(again.errors.length, 1);
    assert.equal(again.errors[0].id, "row-3");
    assert.deepEqual([...state.updates].sort(), ["row-1", "row-2"]);
  });

  it("honors --limit", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(
      runOpts(fetchFn, { apply: true, limit: 1 }),
    );
    assert.equal(summary.selected, 1);
    assert.deepEqual(state.updates, ["row-1"]);
  });
});
