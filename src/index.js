/**
 * Cloudflare Email + HTTP Worker — Phase 1 inbound + Phase 2a compose + operator UI
 */

import { handleInbound } from "./pipeline.js";
import { handleCompose } from "./compose.js";
import { handleConsole } from "./ui_console.js";
import { hasRoutingYaml, loadConfig } from "./load_config.js";

/**
 * @param {object} obj
 * @param {number} [status]
 */
function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

export default {
  async email(message, env, _ctx) {
    if (!env.DB) {
      console.error("DB binding missing");
      throw new Error("cf-email-gateway: DB binding missing");
    }
    if (!env.ARCHIVE) {
      console.error("ARCHIVE binding missing");
      throw new Error("cf-email-gateway: ARCHIVE binding missing");
    }
    let config;
    try {
      config = loadConfig(env);
    } catch (err) {
      console.error("ROUTING_YAML / config load failed", err);
      throw err instanceof Error
        ? err
        : new Error("cf-email-gateway: ROUTING_YAML secret missing or empty");
    }
    await handleInbound(env, message, config);
  },

  async fetch(request, env, _ctx) {
    const url = new URL(request.url);

    // Health stays up without a valid routing SoT so probes work; clients must
    // check routing_ok (non-empty parseable ROUTING_YAML).
    if (request.method === "GET" && url.pathname === "/health") {
      let routing_ok = false;
      if (hasRoutingYaml(env)) {
        try {
          loadConfig(env);
          routing_ok = true;
        } catch (err) {
          console.error("health: routing config load failed", err);
        }
      }
      return json({
        ok: true,
        service: env.SERVICE_NAME || "cf-email-gateway",
        routing_ok,
      });
    }

    // Operator console (CF Access on /ui* at edge). Needs DB + ARCHIVE.
    // Routed before routing-config gate so the console works even if compose
    // config is broken (still needs live D1/R2 bindings).
    if (
      url.pathname === "/ui" ||
      url.pathname.startsWith("/ui/") ||
      url.pathname.startsWith("/api/console")
    ) {
      if (!env.DB || !env.ARCHIVE) {
        return json({ ok: false, error: "DB/ARCHIVE binding missing" }, 503);
      }
      const consoleRes = await handleConsole(request, env);
      if (consoleRes) return consoleRes;
    }

    let config;
    try {
      config = loadConfig(env);
    } catch (err) {
      console.error("config load failed", err);
      const message =
        err instanceof Error ? err.message : "routing config load failed";
      // Absent, empty, or unparsable ROUTING_YAML → fail closed (no example ACL).
      return json({ ok: false, error: message }, 503);
    }
    return handleCompose(request, env, config);
  },
};

export { loadConfig, hasRoutingYaml, isRoutingConfigError } from "./load_config.js";
