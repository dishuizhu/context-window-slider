import http from "node:http";

// Fixed port + token so the injected renderer script (which lives in app.asar and
// cannot read files) can reach the server. Local-only bind; the token keeps a
// stray local page from calling it.
export const POPOVER_PORT = 52318;
export const POPOVER_TOKEN = "ctxw-9f3k7pq2x5";

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "X-Ctx-Token, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

/**
 * @param {{getState:()=>Promise<any>, setValue:(v:number)=>Promise<any>, resetValue:()=>Promise<any>, log?:(lvl:string,msg:string,detail?:string)=>void, port?:number, token?:string}} deps
 */
export function startPopoverServer(deps) {
  const { getState, setValue, resetValue, log } = deps;
  const port = deps.port ?? POPOVER_PORT;
  const token = deps.token ?? POPOVER_TOKEN;

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders());
        res.end();
        return;
      }
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const provided = req.headers["x-ctx-token"] ?? url.searchParams.get("token");
      if (provided !== token) {
        sendJson(res, 401, { ok: false, error: "unauthorized" });
        return;
      }

      if (url.pathname === "/api/state" && req.method === "GET") {
        sendJson(res, 200, await getState());
        return;
      }
      if (url.pathname === "/api/set" && req.method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await setValue(Number(body?.value)));
        return;
      }
      if (url.pathname === "/api/reset" && req.method === "POST") {
        sendJson(res, 200, await resetValue());
        return;
      }
      sendJson(res, 404, { ok: false, error: "not found" });
    } catch (err) {
      sendJson(res, 500, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  server.on("error", (err) => log?.("warn", "popover server error", err?.message));
  server.listen(port, "127.0.0.1");
  // Don't let the server hold the process open on its own.
  server.unref?.();
  return server;
}

export function stopPopoverServer(server) {
  if (!server) return;
  try {
    server.close();
  } catch {
    // ignore
  }
}