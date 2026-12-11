/**
 * Operator console: inbound / outbound lists + HTML body view (R2 .eml).
 * Edge gate = Cloudflare Access on /ui* (and optional /api/console*).
 * Does not replace compose token auth.
 */

import { classifyDirection, parseEml } from "./mime_parse.js";

const LIST_LIMIT = 80;

/**
 * @param {Request} request
 * @param {object} env
 * @returns {Promise<Response|null>} null = not a console route
 */
export async function handleConsole(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";

  if (request.method !== "GET") return null;

  if (path === "/ui" || path === "/ui/") {
    return listPage(env, url);
  }

  const viewMatch = path.match(/^\/ui\/m\/([^/]+)\/view$/);
  if (viewMatch) {
    return viewHtmlPage(env, decodeURIComponent(viewMatch[1]));
  }

  const rawMatch = path.match(/^\/ui\/m\/([^/]+)\/raw$/);
  if (rawMatch) {
    return rawEml(env, decodeURIComponent(rawMatch[1]));
  }

  const detailMatch = path.match(/^\/ui\/m\/([^/]+)$/);
  if (detailMatch) {
    return detailPage(env, decodeURIComponent(detailMatch[1]));
  }

  if (path === "/api/console/messages") {
    const dir = (url.searchParams.get("dir") || "in").toLowerCase();
    const q = (url.searchParams.get("q") || "").trim();
    const rows = await listMessages(env.DB, dir, q);
    return json({ messages: rows, dir });
  }

  return null;
}

/* ── queries ─────────────────────────────────────────────────────── */

/**
 * @param {D1Database} db
 * @param {'in'|'out'|'all'} dir
 * @param {string} q
 */
async function listMessages(db, dir, q) {
  // Pull recent rows + rollup methods, filter direction in JS (simple + correct).
  let sql = `
    SELECT
      i.id,
      i.received_at,
      i.envelope_from,
      i.envelope_to,
      i.recipient_domain,
      i.subject,
      i.message_id,
      i.status,
      i.rule_id,
      i.r2_key,
      i.raw_size,
      i.last_error,
      GROUP_CONCAT(DISTINCT t.method) AS methods,
      GROUP_CONCAT(DISTINCT t.destination) AS destinations,
      GROUP_CONCAT(DISTINCT t.send_as) AS send_as_list,
      MAX(t.state) AS target_state
    FROM inbound_messages i
    LEFT JOIN delivery_targets t ON t.inbound_id = i.id
  `;
  const binds = [];
  if (q) {
    sql += ` WHERE (
      i.subject LIKE ? OR i.envelope_from LIKE ? OR i.envelope_to LIKE ?
      OR i.message_id LIKE ? OR i.id LIKE ? OR i.rule_id LIKE ?
    )`;
    const like = `%${q}%`;
    binds.push(like, like, like, like, like, like);
  }
  sql += `
    GROUP BY i.id
    ORDER BY i.received_at DESC
    LIMIT 400
  `;
  const stmt = db.prepare(sql);
  const { results } = binds.length ? await stmt.bind(...binds).all() : await stmt.all();
  const mapped = (results || []).map((r) => {
    const direction = classifyDirection(r);
    return {
      id: r.id,
      direction,
      received_at: r.received_at,
      from: r.envelope_from || "",
      to: r.envelope_to || "",
      domain: r.recipient_domain || "",
      subject: r.subject || "(no subject)",
      message_id: r.message_id || "",
      status: r.status || "",
      rule_id: r.rule_id || "",
      r2_key: r.r2_key || null,
      raw_size: r.raw_size,
      last_error: r.last_error || "",
      methods: r.methods || "",
      destinations: r.destinations || "",
      send_as: r.send_as_list || "",
      target_state: r.target_state || "",
    };
  });
  const filtered =
    dir === "all" ? mapped : mapped.filter((m) => m.direction === dir);
  return filtered.slice(0, LIST_LIMIT);
}

/**
 * @param {D1Database} db
 * @param {string} id
 */
async function getMessage(db, id) {
  const row = await db
    .prepare(
      `SELECT
        i.*,
        GROUP_CONCAT(DISTINCT t.method) AS methods,
        GROUP_CONCAT(DISTINCT t.destination) AS destinations,
        GROUP_CONCAT(DISTINCT t.send_as) AS send_as_list
      FROM inbound_messages i
      LEFT JOIN delivery_targets t ON t.inbound_id = i.id
      WHERE i.id = ?
      GROUP BY i.id`,
    )
    .bind(id)
    .first();
  if (!row) return null;

  const { results: targets } = await db
    .prepare(
      `SELECT id, destination, method, provider, send_as, state, attempt_count,
              last_error, last_provider_message_id, last_attempt_at, succeeded_at
       FROM delivery_targets WHERE inbound_id = ? ORDER BY destination`,
    )
    .bind(id)
    .all();

  const { results: attempts } = await db
    .prepare(
      `SELECT id, destination, attempt_number, started_at, finished_at, success,
              error, method, provider, send_as, provider_message_id, provider_status
       FROM delivery_attempts WHERE inbound_id = ?
       ORDER BY started_at ASC LIMIT 100`,
    )
    .bind(id)
    .all();

  return {
    id: row.id,
    direction: classifyDirection(row),
    received_at: row.received_at,
    updated_at: row.updated_at,
    from: row.envelope_from || "",
    to: row.envelope_to || "",
    domain: row.recipient_domain || "",
    subject: row.subject || "(no subject)",
    message_id: row.message_id || "",
    status: row.status || "",
    rule_id: row.rule_id || "",
    r2_key: row.r2_key || null,
    raw_size: row.raw_size,
    archived_at: row.archived_at,
    last_error: row.last_error || "",
    methods: row.methods || "",
    destinations: row.destinations || "",
    send_as: row.send_as_list || "",
    targets: targets || [],
    attempts: attempts || [],
  };
}

/**
 * @param {R2Bucket} bucket
 * @param {string} key
 */
async function loadEml(bucket, key) {
  if (!bucket || !key) return null;
  const obj = await bucket.get(key);
  if (!obj) return null;
  return await obj.text();
}

/* ── pages ───────────────────────────────────────────────────────── */

async function listPage(env, url) {
  const dir = normalizeDir(url.searchParams.get("dir"));
  const q = (url.searchParams.get("q") || "").trim();
  const rows = await listMessages(env.DB, dir, q);
  return html(renderList(rows, dir, q));
}

async function detailPage(env, id) {
  const msg = await getMessage(env.DB, id);
  if (!msg) return html(renderNotFound(id));
  let parsed = null;
  let parseError = null;
  if (msg.r2_key) {
    try {
      const raw = await loadEml(env.ARCHIVE, msg.r2_key);
      if (raw) parsed = parseEml(raw);
      else parseError = "archive object missing";
    } catch (e) {
      parseError = e?.message || String(e);
    }
  }
  return html(renderDetail(msg, parsed, parseError));
}

async function viewHtmlPage(env, id) {
  const msg = await getMessage(env.DB, id);
  if (!msg) return html(renderNotFound(id));
  if (!msg.r2_key) {
    return html(
      shell(
        "No archive",
        `<div class="card"><div class="empty">No R2 archive for this message.
        <div style="margin-top:1rem"><a href="/ui/m/${esc(id)}">← Detail</a></div></div></div>`,
      ),
    );
  }
  const raw = await loadEml(env.ARCHIVE, msg.r2_key);
  if (!raw) {
    return html(
      shell(
        "Missing object",
        `<div class="card"><div class="empty">R2 key present but object not found.
        <div class="mono muted">${esc(msg.r2_key)}</div>
        <div style="margin-top:1rem"><a href="/ui/m/${esc(id)}">← Detail</a></div></div></div>`,
      ),
    );
  }
  const parsed = parseEml(raw);
  let bodyHtml = parsed.html || "";
  if (!bodyHtml && parsed.text) {
    bodyHtml = `<pre style="white-space:pre-wrap;font:14px/1.45 ui-sans-serif,system-ui,sans-serif">${esc(parsed.text)}</pre>`;
  }
  if (!bodyHtml) {
    bodyHtml = `<p style="font:14px system-ui">No text/html or text/plain part found. <a href="/ui/m/${esc(id)}/raw">Download .eml</a></p>`;
  }
  // srcdoc + sandbox: no scripts, no top-nav. Still operator-only behind Access.
  const srcdoc = buildSrcdoc(bodyHtml, parsed);
  return html(renderViewer(msg, srcdoc));
}

async function rawEml(env, id) {
  const msg = await getMessage(env.DB, id);
  if (!msg) return new Response("Not found", { status: 404 });
  if (!msg.r2_key) return new Response("No archive", { status: 404 });
  const obj = await env.ARCHIVE.get(msg.r2_key);
  if (!obj) return new Response("Archive missing", { status: 404 });
  const body = await obj.arrayBuffer();
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "message/rfc822",
      "content-disposition": `attachment; filename="${id}.eml"`,
      "cache-control": "no-store",
    },
  });
}

function normalizeDir(d) {
  const x = (d || "in").toLowerCase();
  if (x === "out" || x === "outbound" || x === "sent") return "out";
  if (x === "all") return "all";
  return "in";
}

/* ── render ──────────────────────────────────────────────────────── */

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function html(body) {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function fmtTs(ms) {
  if (ms == null || ms === "") return "—";
  const n = Number(ms);
  if (!Number.isFinite(n)) return "—";
  try {
    return new Date(n).toISOString().replace("T", " ").replace(/\.\d+Z$/, " Z");
  } catch {
    return "—";
  }
}

function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function dirBadge(dir) {
  if (dir === "out") return `<span class="badge out">Outbound</span>`;
  return `<span class="badge in">Inbound</span>`;
}

function statusBadge(status) {
  const s = (status || "").toLowerCase();
  let cls = "muted";
  if (s.includes("completed")) cls = "ok";
  else if (s.includes("pending")) cls = "warn";
  else if (s.includes("fail") || s.includes("error")) cls = "bad";
  return `<span class="badge ${cls}">${esc(status || "—")}</span>`;
}

function shell(title, body, activeDir = "") {
  const tab = (dir, label) => {
    const href = dir ? `/ui?dir=${dir}` : "/ui?dir=all";
    const key = dir || "all";
    const cls = activeDir === key ? "active" : "";
    return `<a href="${href}" class="${cls}">${label}</a>`;
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>${esc(title)} · CFEG</title>
<style>
  :root {
    --bg: #0b1220; --panel: #121a2b; --panel2: #182338; --border: #243044;
    --text: #e7eefc; --muted: #8fa0bc; --accent: #5b9dff;
    --ok: #2ecc8a; --warn: #f0b429; --bad: #ff6b6b; --in: #4da3ff; --out: #c084fc;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
    background: radial-gradient(1200px 600px at 10% -10%, #1a2744 0%, var(--bg) 55%);
    color: var(--text); min-height: 100vh;
  }
  a { color: var(--accent); text-decoration: none; }
  a:hover { text-decoration: underline; }
  header {
    display: flex; gap: 1rem; align-items: center; justify-content: space-between; flex-wrap: wrap;
    padding: 1rem 1.25rem; border-bottom: 1px solid var(--border);
    background: rgba(11,18,32,.85); backdrop-filter: blur(8px); position: sticky; top: 0; z-index: 2;
  }
  header h1 { margin: 0; font-size: 1.05rem; font-weight: 650; }
  header .sub { color: var(--muted); font-size: 12px; }
  .tabs { display: flex; gap: .4rem; }
  .tabs a {
    padding: .4rem .75rem; border-radius: 999px; border: 1px solid var(--border);
    color: var(--muted); background: var(--panel2); font-weight: 600; font-size: 12px;
  }
  .tabs a.active { color: #041018; background: var(--accent); border-color: transparent; }
  main { max-width: 1100px; margin: 0 auto; padding: 1.25rem; }
  main.wide { max-width: 1280px; }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    overflow: hidden; box-shadow: 0 10px 30px rgba(0,0,0,.25);
  }
  .toolbar { display: flex; gap: .75rem; flex-wrap: wrap; align-items: center; margin-bottom: 1rem; }
  input[type=search] {
    background: var(--panel2); border: 1px solid var(--border); color: var(--text);
    border-radius: 8px; padding: .55rem .75rem; min-width: 220px; flex: 1;
  }
  button, .btn {
    background: var(--accent); color: #041018; border: 0; border-radius: 8px;
    padding: .55rem .9rem; font-weight: 650; cursor: pointer; display: inline-block;
  }
  .btn.secondary { background: var(--panel2); color: var(--text); border: 1px solid var(--border); }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .7rem .85rem; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .06em; background: var(--panel2); }
  tr:hover td { background: rgba(91,157,255,.06); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .muted { color: var(--muted); }
  .badge {
    display: inline-block; padding: .15rem .5rem; border-radius: 999px; font-size: 11px; font-weight: 700;
    border: 1px solid var(--border); background: var(--panel2);
  }
  .badge.ok { color: var(--ok); border-color: rgba(46,204,138,.35); background: rgba(46,204,138,.1); }
  .badge.warn { color: var(--warn); border-color: rgba(240,180,41,.35); background: rgba(240,180,41,.1); }
  .badge.bad { color: var(--bad); border-color: rgba(255,107,107,.35); background: rgba(255,107,107,.1); }
  .badge.in { color: var(--in); border-color: rgba(77,163,255,.35); background: rgba(77,163,255,.1); }
  .badge.out { color: var(--out); border-color: rgba(192,132,252,.35); background: rgba(192,132,252,.1); }
  .badge.muted { color: var(--muted); }
  .meta-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: .75rem;
    padding: 1rem; border-bottom: 1px solid var(--border);
  }
  .meta-grid .k { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
  .meta-grid .v { margin-top: .2rem; word-break: break-word; }
  .empty { padding: 2rem; text-align: center; color: var(--muted); }
  .viewer-frame {
    width: 100%; min-height: 70vh; border: 0; background: #fff; border-radius: 0 0 12px 12px;
  }
  footer { color: var(--muted); font-size: 12px; padding: 1.5rem 0; text-align: center; }
  .preview {
    padding: 1rem; background: #0e1524; border-top: 1px solid var(--border);
    max-height: 280px; overflow: auto; white-space: pre-wrap; font: 12px/1.45 ui-monospace, monospace;
    color: var(--muted);
  }
</style>
</head>
<body>
<header>
  <div>
    <h1><a href="/ui">CFEG · Mail console</a></h1>
    <div class="sub">inbound · outbound · HTML view (no download)</div>
  </div>
  <div class="tabs">
    ${tab("in", "Inbound")}
    ${tab("out", "Outbound")}
    ${tab("", "All")}
  </div>
</header>
<main class="${/view/i.test(title) ? "wide" : ""}">${body}</main>
<footer>CFEG archive (D1 + R2). Behind Cloudflare Access. Compose stays token-auth.</footer>
</body>
</html>`;
}

function renderList(rows, dir, q) {
  const title =
    dir === "out" ? "Outbound" : dir === "all" ? "All mail" : "Inbound";
  const search = `
  <form class="toolbar" method="get" action="/ui">
    <input type="hidden" name="dir" value="${esc(dir)}" />
    <input type="search" name="q" value="${esc(q)}" placeholder="Search subject, from, to, id…" />
    <button type="submit">Search</button>
    ${q ? `<a class="btn secondary" href="/ui?dir=${esc(dir)}">Clear</a>` : ""}
  </form>`;

  if (!rows.length) {
    return shell(
      title,
      `${search}<div class="card"><div class="empty">No ${esc(dir === "out" ? "outbound" : dir === "all" ? "" : "inbound ")}messages${q ? " match" : ""}.</div></div>`,
    );
  }

  const trs = rows
    .map((r) => {
      const href = `/ui/m/${encodeURIComponent(r.id)}`;
      return `<tr>
        <td>${dirBadge(r.direction)}</td>
        <td>
          <a href="${href}"><strong>${esc(r.subject)}</strong></a>
          <div class="muted mono" style="margin-top:.25rem">${esc(r.id.slice(0, 8))}… · ${esc(r.rule_id || "—")}</div>
        </td>
        <td>
          <div class="mono">${esc(r.from)}</div>
          <div class="muted mono">→ ${esc(r.to)}</div>
        </td>
        <td>${statusBadge(r.status)}
          <div class="muted mono" style="margin-top:.25rem">${esc(r.methods || "—")}</div>
        </td>
        <td class="mono muted">${esc(fmtTs(r.received_at))}
          ${r.r2_key ? "" : '<div class="badge warn">no archive</div>'}
        </td>
      </tr>`;
    })
    .join("");

  const table = `
  <div class="card">
    <table>
      <thead>
        <tr>
          <th>Dir</th>
          <th>Subject</th>
          <th>From → To</th>
          <th>Status</th>
          <th>When</th>
        </tr>
      </thead>
      <tbody>${trs}</tbody>
    </table>
  </div>
  <p class="muted" style="margin-top:.75rem">Showing up to ${LIST_LIMIT} (scanned latest 400).</p>`;

  return shell(title, search + table, dir === "all" ? "all" : dir);
}

function renderDetail(msg, parsed, parseError) {
  const canView = Boolean(msg.r2_key);
  const toolbar = `
  <div class="toolbar">
    <a class="btn secondary" href="/ui?dir=${msg.direction === "out" ? "out" : "in"}">← List</a>
    ${dirBadge(msg.direction)}
    ${statusBadge(msg.status)}
    ${canView ? `<a class="btn" href="/ui/m/${esc(msg.id)}/view">View HTML</a>` : ""}
    ${canView ? `<a class="btn secondary" href="/ui/m/${esc(msg.id)}/raw">Download .eml</a>` : ""}
  </div>`;

  const meta = `
  <div class="card">
    <div class="meta-grid">
      <div><div class="k">Subject</div><div class="v"><strong>${esc(msg.subject)}</strong></div></div>
      <div><div class="k">Direction</div><div class="v">${dirBadge(msg.direction)}</div></div>
      <div><div class="k">From (envelope)</div><div class="v mono">${esc(msg.from)}</div></div>
      <div><div class="k">To (envelope)</div><div class="v mono">${esc(msg.to)}</div></div>
      <div><div class="k">Domain</div><div class="v mono">${esc(msg.domain)}</div></div>
      <div><div class="k">Rule</div><div class="v mono">${esc(msg.rule_id || "—")}</div></div>
      <div><div class="k">Status</div><div class="v">${statusBadge(msg.status)}</div></div>
      <div><div class="k">Received</div><div class="v mono">${esc(fmtTs(msg.received_at))}</div></div>
      <div><div class="k">Message-Id</div><div class="v mono">${esc(msg.message_id || "—")}</div></div>
      <div><div class="k">id</div><div class="v mono">${esc(msg.id)}</div></div>
      <div><div class="k">R2</div><div class="v mono">${esc(msg.r2_key || "—")}</div></div>
      <div><div class="k">Send-as / methods</div><div class="v mono">${esc(msg.send_as || "—")} · ${esc(msg.methods || "—")}</div></div>
      ${msg.last_error ? `<div><div class="k">Last error</div><div class="v" style="color:var(--bad)">${esc(msg.last_error)}</div></div>` : ""}
    </div>`;

  let preview = "";
  if (parsed) {
    const snip = (parsed.text || "").slice(0, 2000) || (parsed.html ? "(html body present — open View HTML)" : "(empty body)");
    preview = `<div class="preview">${esc(snip)}</div>`;
  } else if (parseError) {
    preview = `<div class="preview" style="color:var(--bad)">${esc(parseError)}</div>`;
  }

  const targets = `
    <table>
      <thead><tr><th>Destination</th><th>Method</th><th>Send-as</th><th>State</th><th>Attempts</th></tr></thead>
      <tbody>
        ${(msg.targets || [])
          .map(
            (t) => `<tr>
          <td class="mono">${esc(t.destination)}</td>
          <td>${esc(t.method)}</td>
          <td class="mono">${esc(t.send_as || "—")}</td>
          <td>${statusBadge(t.state)}</td>
          <td class="mono">${esc(t.attempt_count)}</td>
        </tr>`,
          )
          .join("") || `<tr><td colspan="5" class="muted">No delivery targets</td></tr>`}
      </tbody>
    </table>`;

  const attempts = `
    <table>
      <thead><tr><th>When</th><th>#</th><th>Dest</th><th>OK</th><th>Detail</th></tr></thead>
      <tbody>
        ${(msg.attempts || [])
          .map(
            (a) => `<tr>
          <td class="mono muted">${esc(fmtTs(a.started_at))}</td>
          <td>${esc(a.attempt_number)}</td>
          <td class="mono">${esc(a.destination)}</td>
          <td>${a.success ? '<span class="badge ok">yes</span>' : '<span class="badge bad">no</span>'}</td>
          <td class="muted">${esc(a.error || a.provider_status || a.provider_message_id || "—")}</td>
        </tr>`,
          )
          .join("") || `<tr><td colspan="5" class="muted">No attempts logged</td></tr>`}
      </tbody>
    </table>`;

  return shell(
    msg.subject,
    `${toolbar}${meta}${preview}
    <div style="padding:.75rem 1rem;border-top:1px solid var(--border)"><strong>Delivery targets</strong></div>
    ${targets}
    <div style="padding:.75rem 1rem;border-top:1px solid var(--border)"><strong>Attempts</strong></div>
    ${attempts}
    </div>`,
  );
}

function renderViewer(msg, srcdoc) {
  const attr = srcdoc.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  return shell(
    `View · ${msg.subject}`,
    `
  <div class="toolbar">
    <a class="btn secondary" href="/ui/m/${esc(msg.id)}">← Detail</a>
    ${dirBadge(msg.direction)}
    <strong>${esc(msg.subject)}</strong>
    <a class="btn secondary" href="/ui/m/${esc(msg.id)}/raw">Download .eml</a>
  </div>
  <div class="card">
    <div class="meta-grid" style="border-bottom:1px solid var(--border)">
      <div><div class="k">From</div><div class="v mono">${esc(msg.from)}</div></div>
      <div><div class="k">To</div><div class="v mono">${esc(msg.to)}</div></div>
      <div><div class="k">When</div><div class="v mono">${esc(fmtTs(msg.received_at))}</div></div>
    </div>
    <iframe class="viewer-frame" sandbox="allow-same-origin" referrerpolicy="no-referrer" srcdoc="${attr}"></iframe>
  </div>`,
    msg.direction === "out" ? "out" : "in",
  );
}

function buildSrcdoc(bodyHtml, parsed) {
  // If body already looks like full document, inject base styles only lightly
  const hasHtml = /<html[\s>]/i.test(bodyHtml);
  const title = esc(parsed?.subject || "message");
  if (hasHtml) {
    // strip scripts for safety even inside sandbox
    const cleaned = bodyHtml
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
      .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    return cleaned;
  }
  return `<!doctype html><html><head><meta charset="utf-8"/><title>${title}</title>
<style>body{margin:16px;font:15px/1.5 system-ui,sans-serif;color:#111;background:#fff}img{max-width:100%}a{color:#06c}</style>
</head><body>${bodyHtml}</body></html>`;
}

function renderNotFound(id) {
  return shell(
    "Not found",
    `<div class="card"><div class="empty">No message <span class="mono">${esc(id)}</span>.
    <div style="margin-top:1rem"><a href="/ui">← Console</a></div></div></div>`,
  );
}
