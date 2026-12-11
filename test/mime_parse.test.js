import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyDirection,
  decodeMimeWords,
  parseEml,
} from "../src/mime_parse.js";

describe("classifyDirection", () => {
  it("marks send_proxy / reply_token as out", () => {
    assert.equal(classifyDirection({ rule_id: "send_proxy" }), "out");
    assert.equal(classifyDirection({ rule_id: "reply_token" }), "out");
    assert.equal(
      classifyDirection({ status: "reply_token_completed" }),
      "out",
    );
    assert.equal(
      classifyDirection({ methods: "provider_send" }),
      "out",
    );
  });
  it("marks normal forward as in", () => {
    assert.equal(
      classifyDirection({
        rule_id: "satinata-serafim-ns",
        status: "completed",
        methods: "cf_forward",
      }),
      "in",
    );
  });
});

describe("parseEml", () => {
  it("reads simple text/plain", () => {
    const raw = [
      "From: a@example.com",
      "To: b@example.com",
      "Subject: Hello",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "Body line",
    ].join("\r\n");
    const p = parseEml(raw);
    assert.equal(p.subject, "Hello");
    assert.match(p.text, /Body line/);
    assert.equal(p.html, "");
  });

  it("picks html from multipart/alternative", () => {
    const raw = [
      "From: a@example.com",
      "Subject: =?utf-8?B?SGVsbG8=?=",
      "Content-Type: multipart/alternative; boundary=BOUND",
      "",
      "--BOUND",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "plain",
      "--BOUND",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>html body</p>",
      "--BOUND--",
      "",
    ].join("\r\n");
    const p = parseEml(raw);
    assert.equal(p.subject, "Hello");
    assert.match(p.html, /html body/);
    assert.match(p.text, /plain/);
  });

  it("decodes quoted-printable html", () => {
    const raw = [
      "Subject: qp",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "<p>caf=C3=A9</p>",
    ].join("\r\n");
    const p = parseEml(raw);
    assert.match(p.html, /café|caf/);
  });
});

describe("decodeMimeWords", () => {
  it("handles B encoding", () => {
    assert.equal(decodeMimeWords("=?utf-8?B?SGVsbG8=?="), "Hello");
  });
});
