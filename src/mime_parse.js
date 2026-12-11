/**
 * Minimal RFC822-ish parse for operator UI (no deps).
 * Goal: extract subject/from/to + text/html + text/plain for in-browser view.
 * Not a full MIME library — best-effort for archived .eml.
 */

/**
 * @param {string} raw
 * @returns {{ headers: Record<string,string>, headerList: {name:string,value:string}[], body: string }}
 */
export function splitHeadersBody(raw) {
  const norm = String(raw || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const idx = norm.search(/\n\n/);
  if (idx < 0) {
    return { headers: {}, headerList: [], body: norm };
  }
  const head = norm.slice(0, idx);
  const body = norm.slice(idx + 2);
  const headerList = [];
  const headers = {};
  let cur = null;
  for (const line of head.split("\n")) {
    if (/^[ \t]/.test(line) && cur) {
      cur.value += " " + line.trim();
      continue;
    }
    const m = line.match(/^([^:\s]+)\s*:\s*(.*)$/);
    if (!m) continue;
    cur = { name: m[1], value: m[2] };
    headerList.push(cur);
  }
  for (const h of headerList) {
    const k = h.name.toLowerCase();
    if (headers[k] == null) headers[k] = h.value;
    else headers[k] += ", " + h.value;
  }
  return { headers, headerList, body };
}

/**
 * @param {string} raw
 */
export function parseEml(raw) {
  const top = splitHeadersBody(raw);
  const ct = top.headers["content-type"] || "text/plain";
  const parts = extractParts(ct, top.body, top.headers);
  const htmlPart = parts.find((p) => p.type.startsWith("text/html"));
  const textPart = parts.find((p) => p.type.startsWith("text/plain"));
  return {
    subject: decodeMimeWords(top.headers.subject || ""),
    from: decodeMimeWords(top.headers.from || ""),
    to: decodeMimeWords(top.headers.to || ""),
    cc: decodeMimeWords(top.headers.cc || ""),
    date: top.headers.date || "",
    messageId: top.headers["message-id"] || "",
    contentType: ct,
    text: textPart ? textPart.text : parts.length === 1 && parts[0].type.startsWith("text/") ? parts[0].text : "",
    html: htmlPart ? htmlPart.text : "",
    parts: parts.map((p) => ({
      type: p.type,
      name: p.name || null,
      size: p.text?.length || 0,
      disposition: p.disposition || null,
    })),
  };
}

/**
 * @param {string} contentType
 * @param {string} body
 * @param {Record<string,string>} headers
 */
function extractParts(contentType, body, headers) {
  const ctLower = contentType.toLowerCase();
  const boundary = getParam(contentType, "boundary");
  if (ctLower.includes("multipart/") && boundary) {
    return splitMultipart(body, boundary);
  }
  const encoding = (headers["content-transfer-encoding"] || "").toLowerCase();
  const disposition = headers["content-disposition"] || "";
  const name = getParam(contentType, "name") || getParam(disposition, "filename") || null;
  const text = decodeBody(body, encoding, contentType);
  const type = contentType.split(";")[0].trim().toLowerCase() || "text/plain";
  return [{ type, text, name, disposition }];
}

/**
 * @param {string} body
 * @param {string} boundary
 */
function splitMultipart(body, boundary) {
  const delim = `--${boundary}`;
  const chunks = body.split(delim);
  const out = [];
  for (const chunk of chunks) {
    let c = chunk;
    if (c.startsWith("--")) break;
    if (c.startsWith("\n")) c = c.slice(1);
    if (c.endsWith("\n")) c = c.slice(0, -1);
    c = c.replace(/^\n/, "").replace(/\n$/, "");
    if (!c.trim() || c.trim() === "--") continue;
    const part = splitHeadersBody(c);
    const pct = part.headers["content-type"] || "text/plain";
    const nestedBoundary = getParam(pct, "boundary");
    if (pct.toLowerCase().includes("multipart/") && nestedBoundary) {
      out.push(...splitMultipart(part.body, nestedBoundary));
      continue;
    }
    const encoding = (part.headers["content-transfer-encoding"] || "").toLowerCase();
    const disposition = part.headers["content-disposition"] || "";
    const name =
      getParam(pct, "name") ||
      getParam(disposition, "filename") ||
      null;
    const type = pct.split(";")[0].trim().toLowerCase() || "application/octet-stream";
    // skip pure attachments for body pick (still listed)
    const text = decodeBody(part.body, encoding, pct);
    out.push({
      type,
      text,
      name: name ? stripQuotes(name) : null,
      disposition: disposition || null,
    });
  }
  return out;
}

/**
 * @param {string} body
 * @param {string} encoding
 * @param {string} contentType
 */
function decodeBody(body, encoding, contentType) {
  let raw = body || "";
  // strip trailing boundary junk whitespace
  raw = raw.replace(/^\n+/, "").replace(/\n+$/, "");
  const enc = (encoding || "").trim().toLowerCase();
  let bytes;
  if (enc === "base64") {
    const b64 = raw.replace(/\s+/g, "");
    try {
      bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    } catch {
      return raw;
    }
  } else if (enc === "quoted-printable") {
    return decodeQuotedPrintable(raw, charsetOf(contentType));
  } else {
    return decodeMimeWords(raw);
  }
  const cs = charsetOf(contentType);
  try {
    return new TextDecoder(cs || "utf-8", { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

/**
 * @param {string} s
 * @param {string} [charset]
 */
function decodeQuotedPrintable(s, charset) {
  const cleaned = s.replace(/=\n/g, "").replace(/=\r\n/g, "");
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === "=" && i + 2 < cleaned.length) {
      const hex = cleaned.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(cleaned.charCodeAt(i) & 0xff);
  }
  try {
    return new TextDecoder(charset || "utf-8", { fatal: false }).decode(
      Uint8Array.from(bytes),
    );
  } catch {
    return String.fromCharCode(...bytes);
  }
}

/**
 * @param {string} s
 */
export function decodeMimeWords(s) {
  if (!s) return "";
  return String(s).replace(
    /=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g,
    (_m, charset, enc, data) => {
      try {
        if (enc.toLowerCase() === "b") {
          const bytes = Uint8Array.from(atob(data.replace(/\s+/g, "")), (c) =>
            c.charCodeAt(0),
          );
          return new TextDecoder(charset || "utf-8", { fatal: false }).decode(
            bytes,
          );
        }
        // Q encoding
        const q = data.replace(/_/g, " ");
        return decodeQuotedPrintable(q, charset);
      } catch {
        return data;
      }
    },
  );
}

/**
 * @param {string} header
 * @param {string} name
 */
function getParam(header, name) {
  if (!header) return null;
  const re = new RegExp(
    `(?:^|;|\\s)${name}\\s*=\\s*("(?:\\\\.|[^"])*"|[^;\\s]+)`,
    "i",
  );
  const m = header.match(re);
  return m ? stripQuotes(m[1]) : null;
}

function stripQuotes(s) {
  const t = String(s || "").trim();
  if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/\\"/g, '"');
  return t;
}

function charsetOf(contentType) {
  return getParam(contentType || "", "charset") || "utf-8";
}

/**
 * Classify CFEG row as inbound vs outbound for the operator UI.
 * @param {{ rule_id?: string|null, status?: string|null, methods?: string|null }} row
 * @returns {'in'|'out'}
 */
export function classifyDirection(row) {
  const rule = (row.rule_id || "").toLowerCase();
  const status = (row.status || "").toLowerCase();
  const methods = (row.methods || "").toLowerCase();
  if (
    rule === "send_proxy" ||
    rule === "reply_token" ||
    rule === "reply_hop" ||
    status.includes("send_proxy") ||
    status.includes("reply_token") ||
    status.includes("reply_hop") ||
    methods.includes("provider_send")
  ) {
    return "out";
  }
  return "in";
}
