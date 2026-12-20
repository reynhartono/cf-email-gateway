import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { normalizeConfig } from "../src/config.js";
import * as db from "../src/db.js";
import { handleInbound } from "../src/pipeline.js";
import { decodeMimeWords } from "../src/util.js";
import { createMemoryDb, fakeMessage } from "./memory-db.js";

describe("decodeMimeWords", () => {
  it("decodes B-encoded words", () => {
    assert.equal(decodeMimeWords("=?UTF-8?B?SGVsbG8gV29ybGQ=?="), "Hello World");
    assert.equal(decodeMimeWords("=?utf-8?b?SGVsbG8=?="), "Hello");
  });

  it("decodes Q-encoded words (underscore = space, =XX hex)", () => {
    assert.equal(decodeMimeWords("=?UTF-8?Q?Hello_World?="), "Hello World");
    assert.equal(decodeMimeWords("=?UTF-8?Q?caf=C3=A9?="), "café");
  });

  it("leaves plain text and mixed text correct", () => {
    assert.equal(decodeMimeWords("Plain subject"), "Plain subject");
    assert.equal(decodeMimeWords("Re: =?UTF-8?B?SGVsbG8=?=!"), "Re: Hello!");
    assert.equal(decodeMimeWords(""), "");
  });

  it("drops whitespace between adjacent encoded-words (RFC 2047)", () => {
    assert.equal(
      decodeMimeWords("=?UTF-8?B?SGVs?= =?UTF-8?B?bG8=?="),
      "Hello",
    );
  });

  it("fails open: undecodable words stay verbatim", () => {
    const bad = "=?UTF-8?B?!!!notbase64!!!?=";
    assert.equal(decodeMimeWords(bad), bad);
  });

  it("strips decoded CR/LF/NUL control chars", () => {
    assert.equal(decodeMimeWords("=?UTF-8?Q?Bad=0D=0AGood?="), "BadGood");
    assert.equal(decodeMimeWords("=?UTF-8?Q?Bad=00Good?="), "BadGood");
  });

  it("strips ESC and bidi controls, preserves tab", () => {
    assert.equal(decodeMimeWords("=?UTF-8?Q?Bad=1BGood?="), "BadGood");
    // U+202E RIGHT-TO-LEFT OVERRIDE (E2 80 AE) decodes then strips to "".
    assert.equal(decodeMimeWords("=?UTF-8?B?4oCt?="), "");
    assert.equal(decodeMimeWords("=?UTF-8?Q?Bad=09Tab?="), "Bad\tTab");
  });

  it("honors non-UTF-8 charsets", () => {
    assert.equal(decodeMimeWords("=?ISO-8859-1?Q?caf=E9?="), "café");
  });
});

function tokenConfig() {
  return normalizeConfig({
    version: 1,
    default_inbox: "me@gmail.com",
    archive: { enabled: false },
    reply_tokens: { enabled: true },
    defaults: { send_as: { enabled: false } },
    domains: {
      "example.com": { send_as: { enabled: true } },
    },
  });
}

describe("decoded headers at ingest", () => {
  it("stores decoded subject + mime_from; envelope From unchanged", async () => {
    const DB = createMemoryDb();
    const config = tokenConfig();
    const env = { DB, ARCHIVE: {} };
    // MIME From display name is B-encoded ("Example Bank"); envelope From is
    // a bounce-style return-path on a different host, as in real ESP mail.
    const raw =
      "From: =?UTF-8?B?RXhhbXBsZSBCYW5r?= <alerts@example.com>\r\n" +
      "To: alice@example.com\r\n" +
      "Subject: =?UTF-8?B?WW91ciByZWNlaXB0IGlzIHJlYWR5?=\r\n" +
      "Message-ID: <decoded-1@example.com>\r\n" +
      "\r\n" +
      "Hello";
    const msg = fakeMessage({
      from: "bounce-123@subscribe.example.net",
      to: "alice@example.com",
      raw,
    });

    const res = await handleInbound(env, msg, config, {
      deliver: async () => ({ ok: true }),
    });
    assert.equal(res.status, "completed");

    const row = [...DB._inbound.values()][0];
    assert.equal(row.subject, "Your receipt is ready");
    assert.equal(row.mime_from, "Example Bank <alerts@example.com>");
    assert.equal(row.envelope_from, "bounce-123@subscribe.example.net");
    assert.equal(row.subject_decoded_at, row.received_at);

    // Reply-route subject is the storage copy too — decoded.
    const route = [...DB._replyRoutes.values()][0];
    assert.equal(route.subject, "Your receipt is ready");
  });

  it("stores plain headers unchanged and null mime_from when no From header", async () => {
    const DB = createMemoryDb();
    const config = tokenConfig();
    const env = { DB, ARCHIVE: {} };
    const raw =
      "To: alice@example.com\r\n" +
      "Subject: Plain hello\r\n" +
      "Message-ID: <decoded-2@example.com>\r\n" +
      "\r\n" +
      "Hello";
    const msg = fakeMessage({
      from: "alice.a@example.net",
      to: "alice@example.com",
      raw,
    });

    const res = await handleInbound(env, msg, config, {
      deliver: async () => ({ ok: true }),
    });
    assert.equal(res.status, "completed");

    const row = [...DB._inbound.values()][0];
    assert.equal(row.subject, "Plain hello");
    assert.equal(row.mime_from, null);
    assert.equal(row.subject_decoded_at, row.received_at);
  });

  it("send-proxy: wire Subject stays encoded, stored row is decoded", async () => {
    const DB = createMemoryDb();
    const config = normalizeConfig({
      version: 1,
      archive: { enabled: true },
      token_auth: { authorized_from: ["me@gmail.com"] },
      domains: { "example.com": { send_as: { enabled: true } } },
    });
    const raw =
      "From: =?UTF-8?B?RXhhbXBsZSBCYW5r?= <me@gmail.com>\r\n" +
      "To: shops+friend=gmail.com@example.com\r\n" +
      "Subject: =?UTF-8?B?WW91ciByZWNlaXB0IGlzIHJlYWR5?=\r\n" +
      "Message-ID: <decoded-proxy@example.com>\r\n" +
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass\r\n" +
      "\r\n" +
      "Hello friend";
    const msg = fakeMessage({
      from: "me@gmail.com",
      to: "shops+friend=gmail.com@example.com",
      raw,
    });
    let sent = null;
    const res = await handleInbound({ DB, ARCHIVE: {} }, msg, config, {
      archivePut: async () => ({ ok: true, r2_key: "k" }),
      smtpSend: async (_env, req) => {
        sent = req;
        return { ok: true, providerMessageId: "eid" };
      },
    });
    assert.equal(res.status, "send_proxy_completed");

    // Wire: original encoded-word Subject header is preserved verbatim.
    const mime =
      sent.mimeText ||
      Buffer.from(sent.rawMimeBase64, "base64").toString("utf8");
    assert.match(mime, /Subject: =\?UTF-8\?B\?WW91ciByZWNlaXB0IGlzIHJlYWR5\?=/);

    // Storage: decoded subject + decoded MIME From on the inbound row.
    const row = [...DB._inbound.values()][0];
    assert.equal(row.subject, "Your receipt is ready");
    assert.equal(row.mime_from, "Example Bank <me@gmail.com>");
    assert.equal(row.subject_decoded_at, row.received_at);
  });

  it("reply-hop: wire Subject stays encoded, stored row is decoded", async () => {
    const DB = createMemoryDb();
    const config = normalizeConfig({
      version: 1,
      default_inbox: "me@gmail.com",
      archive: { enabled: false },
      token_auth: { authorized_from: ["me@gmail.com"] },
      reply_tokens: { enabled: true },
      defaults: { send_as: { enabled: false } },
      domains: { "example.com": { send_as: { enabled: true } } },
    });
    const env = { DB, ARCHIVE: {} };

    // Mint: a normal inbound creates the reply route for shops@example.com.
    const mintMsg = fakeMessage({
      from: "alice@a.com",
      to: "shops@example.com",
      raw:
        "From: Alice <alice@a.com>\r\nTo: shops@example.com\r\nSubject: Order\r\n" +
        "Message-ID: <decoded-hop-mint@example.com>\r\n\r\nHello",
    });
    const mint = await handleInbound(env, mintMsg, config, {
      deliver: async () => ({ ok: true }),
    });
    assert.equal(mint.status, "completed");
    const token = [...DB._replyRoutes.keys()][0];
    assert.ok(token);

    const hopRaw =
      "From: me@gmail.com\r\n" +
      `To: r+${token}@example.com\r\n` +
      "Subject: =?UTF-8?B?WW91ciByZWNlaXB0IGlzIHJlYWR5?=\r\n" +
      "Message-ID: <decoded-hop@example.com>\r\n" +
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass\r\n" +
      "\r\n" +
      "Reply body";
    const msg = fakeMessage({
      from: "me@gmail.com",
      to: `r+${token}@example.com`,
      raw: hopRaw,
    });
    let sent = null;
    const res = await handleInbound(env, msg, config, {
      smtpSend: async (_env, req) => {
        sent = req;
        return { ok: true, providerMessageId: "eid" };
      },
    });
    assert.equal(res.status, "reply_token_completed");

    // Wire: original encoded-word Subject header preserved verbatim.
    const mime =
      sent.mimeText ||
      Buffer.from(sent.rawMimeBase64, "base64").toString("utf8");
    assert.match(mime, /Subject: =\?UTF-8\?B\?WW91ciByZWNlaXB0IGlzIHJlYWR5\?=/);

    // Storage: decoded subject + MIME From on the hop inbound row.
    // (Pipeline insert-first creates the row; the handler's own insert is
    // skipped on the dedupe hit, so rule_id stays null here.)
    const row = [...DB._inbound.values()].find(
      (r) => r.message_id === "<decoded-hop@example.com>",
    );
    assert.equal(row.subject, "Your receipt is ready");
    assert.equal(row.mime_from, "me@gmail.com");
    assert.equal(row.subject_decoded_at, row.received_at);
  });

  it("db insert binds omitted mime_from/subject_decoded_at as null", async () => {
    const DB = createMemoryDb();
    await db.insertInbound(DB, {
      id: "bind-default-1",
      dedupe_key: "bind-default",
      received_at: 1,
      updated_at: 1,
      envelope_from: "a@example.com",
      envelope_to: "b@example.com",
      // mime_from + subject_decoded_at omitted on purpose.
      recipient_domain: "example.com",
      subject: "raw",
      message_id: "<bind-default@example.com>",
      raw_sha256: "0".repeat(64),
      archive_enabled: 0,
      r2_key: null,
      raw_size: 1,
      archived_at: null,
      rule_id: null,
      status: "pending_deliveries",
      last_error: null,
    });
    const row = DB._inbound.get("bind-default");
    assert.equal(row.mime_from, null);
    assert.equal(row.subject_decoded_at, null);
  });
});
