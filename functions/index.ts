// @ts-nocheck - Deno edge function
// Supabase postgres-meta running inside the trex Deno edge runtime

// postgres-meta's bundled deps reference `global` (Node) — polyfill before
// the dynamic import so module top-level code (e.g. Fastify, pg) doesn't
// throw "global is not defined" in the Deno edge runtime.
if (typeof (globalThis as any).global === "undefined") {
  (globalThis as any).global = globalThis;
}

let app = null;
let initPromise = null;
let initError = null;

async function ensureApp() {
  if (app) return app;
  if (initError) throw initError;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      // libpg-query's emscripten loader resolves its .wasm next to its own
      // module in the eszip compile dir (/var/tmp/sb-compile-trex/postgres-meta),
      // but the eszip omits binary assets read from disk at runtime, so the load
      // aborts with ENOENT and every pg-meta query 500s. Seed the wasm from the
      // real function path before app.js pulls libpg-query in (mirrors the
      // supabase-storage plugin; copyFile is blocklisted in the edge runtime).
      try {
        const fnPath = Deno.env.get("TREX_FUNCTION_PATH") || ".";
        const { mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
        const wasmRel = "/node_modules/libpg-query/wasm/libpg-query.wasm";
        const targetDir = "/var/tmp/sb-compile-trex/postgres-meta/node_modules/libpg-query/wasm";
        mkdirSync(targetDir, { recursive: true });
        writeFileSync(targetDir + "/libpg-query.wasm", readFileSync(fnPath + "/postgres-meta" + wasmRel));
        console.log("[pg-meta] Seeded libpg-query.wasm into compile dir");
      } catch (e) {
        console.log("[pg-meta] wasm seed skipped:", e.message);
      }

      const { build } = await import("../dist/server/app.js");
      app = build({
        disableRequestLogging: true,
      });
      await app.ready();
      console.log("[pg-meta] Fastify app ready");
      return app;
    } catch (e) {
      initError = e;
      console.error("[pg-meta] Init failed:", e);
      throw e;
    }
  })();

  return initPromise;
}

Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  const corsHeaders = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
    "Access-Control-Allow-Headers": "*",
  };

  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  // Health check (lightweight, no app init required)
  if (url.pathname.endsWith("/health")) {
    if (app) {
      return Response.json({ status: "ok", runtime: "deno-edge", initialized: true });
    }
    return Response.json({ status: "ok", runtime: "deno-edge", initialized: false });
  }

  try {
    const fastifyApp = await ensureApp();

    // Strip the plugin route prefix to get the pg-meta-relative path
    // The full path looks like /plugins/trex/pg-meta-api/...
    // We need to extract the part after /pg-meta-api
    const fullPath = url.pathname;
    const apiIdx = fullPath.indexOf("/pg-meta-api");
    const metaPath = apiIdx >= 0
      ? fullPath.substring(apiIdx + "/pg-meta-api".length) || "/"
      : fullPath;

    // Read request body
    let body = undefined;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try {
        body = await req.arrayBuffer();
        if (body.byteLength === 0) body = undefined;
      } catch {
        body = undefined;
      }
    }

    // Build headers
    const headers = {};
    for (const [key, value] of req.headers.entries()) {
      headers[key] = value;
    }

    // Use Fastify inject() to process the request in-process
    const response = await fastifyApp.inject({
      method: req.method,
      url: metaPath + url.search,
      headers,
      payload: body ? Buffer.from(body) : undefined,
    });

    // Log 5xx errors for debugging
    if (response.statusCode >= 500) {
      console.error("[pg-meta] 500 error on", req.method, metaPath, response.body);
    }

    // Convert Fastify response to Web Response
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value !== undefined) {
        if (Array.isArray(value)) {
          for (const v of value) responseHeaders.append(key, v);
        } else {
          responseHeaders.set(key, String(value));
        }
      }
    }
    // Add CORS
    for (const [k, v] of Object.entries(corsHeaders)) {
      responseHeaders.set(k, v);
    }

    return new Response(response.rawPayload, {
      status: response.statusCode,
      headers: responseHeaders,
    });
  } catch (e) {
    console.error("[pg-meta] Request error:", e);
    return Response.json(
      { error: "pg-meta service error", message: e.message },
      { status: 500, headers: corsHeaders }
    );
  }
});
