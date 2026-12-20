import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  main,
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
function fakeCloud({ rows, objects, onObjectGet, failUpdateFor }) {
  const state = {
    rows: rows.map((r) => ({ ...r })),
    updates: [],
    requests: [],
  };
  const fetchFn = async (url, init = {}) => {
    const u = String(url);
    state.requests.push({
      url: u,
      method: init.method || "GET",
      auth: init.headers?.Authorization || "",
    });
    if (u.includes("/r2/buckets/")) {
      // Mirror the real API tail handling: split on literal "/", decode
      // each segment (a whole-key %2F tail would not match a real key).
      const tail = u.split("/objects/")[1];
      const key = tail.split("/").map(decodeURIComponent).join("/");
      if (onObjectGet) onObjectGet(key, state);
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
        const [subject, mime_from, ts, updated_at, id] = params;
        if (failUpdateFor && failUpdateFor.has(id)) {
          return {
            ok: false,
            status: 500,
            json: async () => ({
              success: false,
              errors: [{ message: "update boom" }],
            }),
          };
        }
        const row = state.rows.find((r) => r.id === id);
        let changes = 0;
        if (row && row.subject_decoded_at == null) {
          row.subject = subject;
          row.mime_from = mime_from;
          row.subject_decoded_at = ts;
          row.updated_at = updated_at;
          state.updates.push(id);
          changes = 1;
        }
        return jsonOk({
          success: true,
          result: [{ results: [], meta: { changes } }],
        });
      }
    }
    throw new Error(`unexpected fetch: ${u}`);
  };
  return { state, fetchFn };
}

function makeFixture(fakeOpts = {}) {
  const row1Key = "raw/dt=2026-01-01/domain=example.com/id=row-1.eml";
  return fakeCloud({
    rows: [
      {
        id: "row-1",
        received_at: 100,
        r2_key: row1Key,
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
        // Same received_at as row-2: exercises the keyset tie-break.
        id: "row-2t",
        received_at: 200,
        r2_key: null,
        subject: "=?UTF-8?Q?Tie_Row?=",
        mime_from: null,
        subject_decoded_at: null,
      },
      {
        id: "row-3",
        received_at: 300,
        r2_key: "raw/dt=2026-01-01/domain=example.com/id=missing.eml",
        subject: ENCODED_SUBJECT,
        mime_from: null,
        subject_decoded_at: null,
      },
      {
        id: "row-4",
        received_at: 400,
        r2_key: row1Key,
        subject: "Already processed",
        mime_from: "Example Bank <alerts@example.com>",
        subject_decoded_at: 999,
      },
    ],
    objects: new Map([
      [
        row1Key,
        "From: =?UTF-8?B?RXhhbXBsZSBCYW5r?= <alerts@example.com>\r\n" +
          `Subject: ${ENCODED_SUBJECT}\r\n\r\nBody`,
      ],
    ]),
    ...fakeOpts,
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

  it("rejects flag-like values, empty values, and partial integers", () => {
    assert.throws(() => parseArgs(["--bucket", "--apply"]), /requires a value/);
    assert.throws(() => parseArgs(["--limit", ""]), /requires a value/);
    assert.throws(() => parseArgs(["--limit", "5abc"]), /positive integer/);
    assert.throws(() => parseArgs(["--limit", "3.9"]), /positive integer/);
    assert.throws(() => parseArgs(["--bucket", "-h"]), /requires a value/);
    assert.throws(() => parseArgs(["--concurrency", "257"]), /positive integer/);
    assert.throws(() => parseArgs(["--batch-size", "10001"]), /positive integer/);
    assert.throws(() => parseArgs(["--limit", "10000001"]), /positive integer/);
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

  it("falls back to stored subject when raw message has no Subject header", () => {
    const plan = planBackfillRow(
      { id: "row-x", subject: ENCODED_SUBJECT, r2_key: "raw/x.eml" },
      "From: alerts@example.com\r\n\r\nBody",
    );
    assert.equal(plan.subject, DECODED_SUBJECT);
    assert.equal(plan.mime_from, "alerts@example.com");
    assert.equal(plan.source, "r2");
  });
});

describe("runBackfill", () => {
  it("dry-run plans everything and writes nothing", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(runOpts(fetchFn));
    assert.equal(summary.selected, 4);
    assert.equal(summary.planned, 3);
    assert.equal(summary.updated, 0);
    assert.equal(summary.unarchived, 2);
    assert.equal(summary.errors.length, 1);
    assert.equal(summary.errorCount, 1);
    assert.equal(summary.errors[0].id, "row-3");
    assert.deepEqual(state.updates, []);
    assert.equal(
      state.rows.find((r) => r.id === "row-1").subject,
      ENCODED_SUBJECT,
    );
    assert.equal(
      state.rows.find((r) => r.id === "row-2").subject,
      "=?UTF-8?Q?Plain_Stored_Subject?=",
    );
    assert.equal(
      state.rows.find((r) => r.id === "row-2t").subject,
      "=?UTF-8?Q?Tie_Row?=",
    );
    assert.equal(state.rows.find((r) => r.id === "row-1").subject_decoded_at, null);
  });

  it("--apply updates R2-backed and stored-only rows, leaves failures untouched", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(runOpts(fetchFn, { apply: true }));
    assert.equal(summary.selected, 4);
    assert.equal(summary.updated, 3);
    assert.equal(summary.raced, 0);
    assert.equal(summary.errors.length, 1);
    assert.deepEqual([...state.updates].sort(), ["row-1", "row-2", "row-2t"]);

    const r1 = state.rows.find((r) => r.id === "row-1");
    assert.equal(r1.subject, DECODED_SUBJECT);
    assert.equal(r1.mime_from, "Example Bank <alerts@example.com>");
    assert.equal(r1.subject_decoded_at, NOW);
    assert.equal(r1.updated_at, NOW);

    const r2 = state.rows.find((r) => r.id === "row-2");
    assert.equal(r2.subject, "Plain Stored Subject");
    assert.equal(r2.mime_from, null);
    assert.equal(r2.subject_decoded_at, NOW);

    const r2t = state.rows.find((r) => r.id === "row-2t");
    assert.equal(r2t.subject, "Tie Row");
    assert.equal(r2t.mime_from, null);
    assert.equal(r2t.subject_decoded_at, NOW);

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
    assert.deepEqual([...state.updates].sort(), ["row-1", "row-2", "row-2t"]);
  });

  it("honors --limit", async () => {
    const { state, fetchFn } = makeFixture();
    const summary = await runBackfill(
      runOpts(fetchFn, { apply: true, limit: 1 }),
    );
    assert.equal(summary.selected, 1);
    assert.deepEqual(state.updates, ["row-1"]);
  });

  it("does not claim updates a concurrent writer already stamped", async () => {
    const { state, fetchFn } = makeFixture({
      onObjectGet: (key, st) => {
        // Concurrent writer stamps row-1 between SELECT and UPDATE.
        const row = st.rows.find((r) => r.id === "row-1");
        if (row && row.subject_decoded_at == null) {
          row.subject = "Concurrent Subject";
          row.subject_decoded_at = 111;
        }
      },
    });
    const summary = await runBackfill(runOpts(fetchFn, { apply: true }));
    assert.equal(summary.raced, 1);
    assert.equal(summary.updated, 2);
    assert.equal(summary.planned, 2);
    const r1 = state.rows.find((r) => r.id === "row-1");
    assert.equal(r1.subject, "Concurrent Subject");
    assert.equal(r1.subject_decoded_at, 111);
  });

  it("counts a failed UPDATE as an error only, row stays retryable", async () => {
    const { state, fetchFn } = makeFixture({
      failUpdateFor: new Set(["row-2"]),
    });
    const summary = await runBackfill(runOpts(fetchFn, { apply: true }));
    assert.equal(summary.updated, 2);
    assert.equal(summary.planned, 2);
    assert.equal(summary.errorCount, 2);
    assert.ok(
      summary.errors.some(
        (e) => e.id === "row-2" && /update boom/.test(e.error),
      ),
    );
    assert.equal(state.rows.find((r) => r.id === "row-2").subject_decoded_at, null);
  });

  it("uses segment-wise R2 key encoding and bearer auth on both APIs", async () => {
    const { state, fetchFn } = makeFixture();
    await runBackfill(runOpts(fetchFn, { apply: true }));
    const r2req = state.requests.find((r) => r.url.includes("/r2/buckets/"));
    assert.ok(
      r2req.url.includes(
        "/r2/buckets/cf-email-gateway/objects/raw/dt%3D2026-01-01/" +
          "domain%3Dexample.com/id%3Drow-1.eml",
      ),
      r2req.url,
    );
    assert.equal(r2req.auth, "Bearer test-token");
    const d1req = state.requests.find((r) =>
      r.url.includes("/d1/database/db/query"),
    );
    assert.equal(d1req.method, "POST");
    assert.equal(d1req.auth, "Bearer test-token");
  });

  it("propagates a fatal SELECT failure (main maps it to exit 1)", async () => {
    const { fetchFn } = makeFixture();
    const failing = async (url, init) => {
      if (String(url).includes("/d1/database/")) {
        return {
          ok: false,
          status: 403,
          json: async () => ({
            success: false,
            errors: [{ message: "forbidden" }],
          }),
        };
      }
      return fetchFn(url, init);
    };
    await assert.rejects(runBackfill(runOpts(failing)), /forbidden/);
  });

  it("caps stored error detail at 100 while errorCount stays exact", async () => {
    const rows = Array.from({ length: 105 }, (_, i) => ({
      id: `err-${i}`,
      received_at: 1000 + i,
      r2_key: `raw/dt=2026-01-01/domain=example.com/id=err-${i}.eml`,
      subject: ENCODED_SUBJECT,
      mime_from: null,
      subject_decoded_at: null,
    }));
    const { fetchFn } = fakeCloud({ rows, objects: new Map() });
    const summary = await runBackfill(runOpts(fetchFn, { batchSize: 1000 }));
    assert.equal(summary.selected, 105);
    assert.equal(summary.errorCount, 105);
    assert.equal(summary.errors.length, 100);
  });

  it("main returns 2 without network when config is missing", async () => {
    const saved = process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_API_TOKEN;
    try {
      const code = await main(["--account", "acc", "--database", "db"]);
      assert.equal(code, 2);
    } finally {
      if (saved != null) process.env.CLOUDFLARE_API_TOKEN = saved;
    }
  });
});
