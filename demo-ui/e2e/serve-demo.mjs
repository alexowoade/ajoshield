// Zero-dependency static server for the AjoShield demo UI.
// Used by Playwright e2e AND the local browser Live Mode load test:
// it sends the same cross-origin-isolation headers as demo-ui/_headers
// (Cloudflare Pages), so what passes locally is what deploys.
//   cd demo-ui && npm run build:live && npm run serve
//   open http://127.0.0.1:4173/?api=http://127.0.0.1:8787
// COEP defaults to credentialless: the Zama relayer and BSC RPC are
// cross-origin and may not send CORP headers; require-corp would block
// them, credentialless still gives crossOriginIsolated + SharedArrayBuffer
// in Chrome. Override with DEMO_COEP=require-corp to test the stricter mode.
import { createServer } from "node:http";
import { access, readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url)); // demo-ui/
// DEMO_-prefixed so a HOST/PORT exported for another project in the
// shell cannot silently move this server off the Playwright baseURL.
const HOST = process.env.DEMO_HOST ?? "127.0.0.1";
const PORT = Number(process.env.DEMO_PORT ?? 4173);
const COEP = process.env.DEMO_COEP ?? "credentialless";
// A/B diagnostic (18 Dec wallet-dead investigation): DEMO_NO_ISOLATION=1
// serves WITHOUT COOP/COEP/CORP/CSP. If MetaMask pops up only in this
// mode, isolation headers are the culprit; if it stays dead, the cause
// is the extension set / a stuck pending request, not this server.
// Live FHE encrypt needs crossOriginIsolated, so this mode is for the
// wallet-connect test only, never the real Live round.
const NO_ISOLATION = process.env.DEMO_NO_ISOLATION === "1";
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error(`DEMO_PORT must be 1..65535, got "${process.env.DEMO_PORT}"`);
  process.exit(1);
}
if (COEP !== "credentialless" && COEP !== "require-corp") {
  console.error(`DEMO_COEP must be credentialless or require-corp, got "${COEP}"`);
  process.exit(1);
}

// Keep in sync with demo-ui/_headers (connect-src also allows the
// localhost spelling of the bot API; standardise on 127.0.0.1 anyway,
// CORS_ORIGIN on the bot API must match the page origin exactly).
const CSP =
  // chrome-extension: allowed so CSP can never block MetaMask's
  // inpage script injection/re-injection (a dead-Connect suspect).
  "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' chrome-extension:; " +
  "worker-src 'self' blob:; " +
  "connect-src 'self' https: http://127.0.0.1:* http://localhost:* chrome-extension:; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
  "base-uri 'none'; form-action 'none'";

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
};

function send(res, status, body, type) {
  res.writeHead(status, NO_ISOLATION ? {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  } : {
    "Content-Type": type,
    "Cache-Control": "no-store",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": COEP,
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  try {
    if (req.method !== "GET" && req.method !== "HEAD") {
      send(res, 405, "Method not allowed", "text/plain; charset=utf-8");
      return;
    }
    const url = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === "/") pathname = "/index.html";
    // Prevent path traversal outside demo-ui/ (separator-aware: a
    // sibling like demo-ui-evil must not pass a prefix check).
    const root = normalize(ROOT).replace(/[/\\]+$/, "");
    const filePath = normalize(join(root, pathname));
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      send(res, 403, "Forbidden", "text/plain; charset=utf-8");
      return;
    }
    const body = await readFile(filePath);
    send(
      res,
      200,
      req.method === "HEAD" ? undefined : body,
      TYPES[extname(filePath)] ?? "application/octet-stream",
    );
  } catch {
    send(res, 404, "Not found", "text/plain; charset=utf-8");
  }
});

server.listen(PORT, HOST, async () => {
  console.log(`AjoShield demo-ui served at http://${HOST}:${PORT}/ from ${ROOT}`);
  console.log(NO_ISOLATION
    ? "NO-ISOLATION A/B MODE: no COOP/COEP/CSP (wallet-connect test only; FHE encrypt will not work)"
    : `Cross-origin isolation: COOP=same-origin COEP=${COEP} (window.crossOriginIsolated should be true)`);
  console.log(`Live Mode: http://${HOST}:${PORT}/?api=http://127.0.0.1:8787`);
  for (const f of ["live-sdk.bundle.js", "encrypt.worker.js"]) {
    try {
      await access(join(ROOT, f));
    } catch {
      console.log(`WARNING: ${f} missing; Live Mode needs: cd demo-ui && npm run build:live`);
    }
  }
});
