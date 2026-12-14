import crypto from "node:crypto";
import http from "node:http";
import {
  DEFAULT_FRIENDBOT_URL,
  fundWithFriendbot,
  generateTestnetKeypair,
  submitTestnetPayment,
} from "./stellar-client.js";
import {
  extractPaymentProof,
  SERVER_NAME,
  SERVER_VERSION,
  StellarGateToolRuntime,
} from "./mcp-server.js";
import type { PaymentProof } from "./types.js";
import { formatAssetDescriptor } from "./x402-gateway.js";

export interface DemoSession {
  sessionId: string;
  publicKey: string;
  secretKey: string;
  createdAt: string;
}

export interface HttpServerOptions {
  runtime: StellarGateToolRuntime;
  friendbotUrl?: string;
  ensureMerchantFunded?: () => Promise<void>;
}

function parseHeaderPaymentProof(headerVal: string | string[] | undefined): PaymentProof | undefined {
  if (!headerVal) return undefined;
  const raw = Array.isArray(headerVal) ? headerVal[0] : headerVal;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    return extractPaymentProof(undefined, trimmed);
  }
  if (trimmed.includes("=")) {
    const parts = Object.fromEntries(
      trimmed.split(";").map((kv) => {
        const [k, ...rest] = kv.split("=");
        return [k.trim(), rest.join("=").trim()];
      }),
    );
    if (parts.txHash) {
      return { txHash: parts.txHash, challengeId: parts.challengeId };
    }
  }
  return { txHash: trimmed };
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const json = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(json);
}

export function createStellarGateHttpServer(options: HttpServerOptions): http.Server {
  const { runtime } = options;
  const friendbotUrl = options.friendbotUrl ?? DEFAULT_FRIENDBOT_URL;
  const demoSessions = new Map<string, DemoSession>();

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = (req.method ?? "GET").toUpperCase();

    try {
      if (method === "GET" && url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderPlaygroundHtml(runtime.gateway.destination, runtime.gateway.horizonUrl));
        return;
      }

      if (method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, {
          ok: true,
          service: SERVER_NAME,
          version: SERVER_VERSION,
          network: "stellar:testnet",
          destination: runtime.gateway.destination,
          horizonUrl: runtime.gateway.horizonUrl,
          stats: runtime.gateway.getStats(),
        });
        return;
      }

      if (method === "GET" && url.pathname === "/api/tools") {
        sendJson(res, 200, runtime.listTools());
        return;
      }

      if (method === "POST" && url.pathname === "/api/challenge") {
        const body = await readJsonBody(req);
        const out = runtime.issueToolChallenge(String(body.tool ?? ""));
        sendJson(res, out.httpStatus, out.payload);
        return;
      }

      if (method === "POST" && url.pathname.startsWith("/api/tools/")) {
        const toolName = decodeURIComponent(url.pathname.slice("/api/tools/".length));
        const body = await readJsonBody(req);
        const proof =
          parseHeaderPaymentProof(req.headers["x-payment-proof"]) ??
          extractPaymentProof(undefined, body.paymentProof as string | { txHash?: string; challengeId?: string } | undefined);

        const out = await runtime.invokeTool(toolName, body, proof);
        const headers: Record<string, string> = {};
        if (out.httpStatus === 402 && out.payload.challenge) {
          const ch = out.payload.challenge as {
            destination: string;
            amount: string;
            asset: { type: "native"; code: "XLM" } | { type: "credit_alphanum4" | "credit_alphanum12"; code: string; issuer: string };
            memo: string;
            challengeId: string;
          };
          headers["X-Payment-Required"] = "stellar-x402-v2";
          headers["WWW-Authenticate"] =
            `X402 network="stellar:testnet", destination="${ch.destination}", ` +
            `amount="${ch.amount}", asset="${formatAssetDescriptor(ch.asset)}", ` +
            `memo="${ch.memo}", challengeId="${ch.challengeId}"`;
        }
        sendJson(res, out.httpStatus, out.payload, headers);
        return;
      }

      if (method === "POST" && url.pathname === "/api/demo/faucet") {
        if (options.ensureMerchantFunded) {
          await options.ensureMerchantFunded();
        }
        const kp = generateTestnetKeypair();
        const fundResult = await fundWithFriendbot(kp.publicKey, friendbotUrl);
        const sessionId = `sess_${crypto.randomBytes(8).toString("hex")}`;
        demoSessions.set(sessionId, {
          sessionId,
          publicKey: kp.publicKey,
          secretKey: kp.secretKey,
          createdAt: new Date().toISOString(),
        });
        sendJson(res, 200, {
          ok: true,
          sessionId,
          payerPublicKey: kp.publicKey,
          merchantDestination: runtime.gateway.destination,
          friendbot: fundResult,
          note: "Ephemeral Testnet-only session keypair held in server memory; never persisted.",
        });
        return;
      }

      if (method === "POST" && url.pathname === "/api/demo/settle") {
        const body = await readJsonBody(req);
        const sessionId = String(body.sessionId ?? "");
        const challengeId = String(body.challengeId ?? "");
        const session = demoSessions.get(sessionId);
        if (!session) {
          sendJson(res, 404, { error: "Demo session not found. Click 'Fund Testnet Agent' first." });
          return;
        }
        const challenge = runtime.gateway.getChallenge(challengeId);
        if (!challenge) {
          sendJson(res, 404, { error: `Challenge '${challengeId}' not found.` });
          return;
        }
        const payment = await submitTestnetPayment({
          secretKey: session.secretKey,
          destination: challenge.destination,
          amount: challenge.amount,
          asset: challenge.asset,
          memo: challenge.memo,
          horizonUrl: runtime.gateway.horizonUrl,
        });
        sendJson(res, 200, {
          ok: true,
          challengeId,
          payment,
        });
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${url.pathname}` });
    } catch (err) {
      sendJson(res, 500, {
        error: "Internal Server Error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

function renderPlaygroundHtml(destination: string, horizonUrl: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>StellarGate MCP — x402 + Stellar Testnet Playground</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #131b31;
      --border: #243154;
      --text: #e6edf7;
      --muted: #93a4c7;
      --accent: #38bdf8;
      --ok: #34d399;
      --warn: #fbbf24;
      --err: #f87171;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top right, #172554 0%, var(--bg) 52%);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap { max-width: 980px; margin: 0 auto; padding: 28px 20px 60px; }
    header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-end; gap: 12px; margin-bottom: 22px; }
    h1 { margin: 0; font-size: 26px; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 14px; margin-top: 4px; }
    .badge {
      display: inline-block; padding: 4px 10px; border-radius: 999px;
      background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.35);
      color: var(--accent); font-size: 12px; font-weight: 600;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
    }
    .card h2 { margin: 0 0 8px; font-size: 15px; color: #fff; }
    .kv { font-family: var(--mono); font-size: 12px; color: var(--muted); word-break: break-all; }
    .kv strong { color: var(--text); }
    label { display: block; font-size: 12px; color: var(--muted); margin: 8px 0 4px; }
    select, input {
      width: 100%; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--border);
      background: #0d1426; color: var(--text); font-size: 13px;
    }
    .steps { display: flex; flex-wrap: wrap; gap: 10px; margin: 16px 0; }
    button {
      padding: 10px 14px; border-radius: 8px; border: 1px solid var(--border);
      background: #1b2848; color: var(--text); font-weight: 600; font-size: 13px;
      cursor: pointer; transition: all 0.15s ease;
    }
    button:hover:not(:disabled) { border-color: var(--accent); background: #21325a; }
    button.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
    button.primary:hover:not(:disabled) { background: #0369a1; }
    button.danger { background: #451a24; border-color: #f87171; color: #fecaca; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    .status-line { font-size: 13px; margin: 10px 0; color: var(--muted); }
    .status-line a { color: var(--ok); text-decoration: none; font-family: var(--mono); }
    .status-line a:hover { text-decoration: underline; }
    pre {
      margin: 0; padding: 14px; border-radius: 10px; background: #070b15;
      border: 1px solid var(--border); overflow-x: auto; font-family: var(--mono);
      font-size: 12px; max-height: 460px; color: #cbd5e1;
    }
    .pill-ok { color: var(--ok); font-weight: 700; }
    .pill-warn { color: var(--warn); font-weight: 700; }
    .pill-err { color: var(--err); font-weight: 700; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>StellarGate MCP — Judge Playground</h1>
        <div class="sub">HTTP 402 / x402 Pay-Per-Call MCP Gateway with Real Stellar Testnet On-Chain Settlement</div>
      </div>
      <span class="badge">stellar:testnet · Protocol 30 · SDK 17.4+</span>
    </header>

    <div class="grid">
      <div class="card">
        <h2>Gateway Config</h2>
        <div class="kv">
          <div><strong>Merchant:</strong> <span id="merchant">${destination}</span></div>
          <div><strong>Horizon:</strong> ${horizonUrl}</div>
          <div><strong>Payer Agent:</strong> <span id="payer">Not funded yet</span></div>
          <div><strong>Active Challenge:</strong> <span id="challengeId">—</span></div>
          <div><strong>Last Tx Hash:</strong> <span id="txHash">—</span></div>
        </div>
      </div>

      <div class="card">
        <h2>Metered MCP Tool</h2>
        <label for="tool">Select Tool</label>
        <select id="tool">
          <option value="analyze_stellar_account">analyze_stellar_account — 0.5 XLM (Live Horizon Analysis)</option>
          <option value="run_agent_workflow">run_agent_workflow — 1.0 XLM (Agentic Workflow)</option>
        </select>
        <label for="taskInput">Task / Target Account (optional)</label>
        <input id="taskInput" value="Audit Stellar Testnet x402 settlement flow" />
      </div>
    </div>

    <div class="steps">
      <button id="btnFaucet" class="primary">1. Fund Testnet Agent (Friendbot)</button>
      <button id="btnChallenge">2. Call Tool (Expect 402)</button>
      <button id="btnSettle" disabled>3. Settle on Stellar Testnet</button>
      <button id="btnUnlock" disabled>4. Retry with X-Payment-Proof</button>
      <button id="btnReplay" class="danger" disabled>5. Test Replay Attack (Expect 409)</button>
    </div>

    <div class="status-line" id="statusLine">Ready. Start with Step 1 to mint a Testnet payer via Friendbot.</div>
    <pre id="output">{ "ready": true, "hint": "Run Steps 1 → 5 to observe the full Stellar x402 + MCP lifecycle." }</pre>
  </div>

  <script>
    const state = { sessionId: null, payerPublicKey: null, challenge: null, txHash: null };
    const $ = (id) => document.getElementById(id);

    function setOutput(statusHtml, data) {
      $("statusLine").innerHTML = statusHtml;
      $("output").textContent = JSON.stringify(data, null, 2);
    }

    function toolPayload() {
      const tool = $("tool").value;
      const val = $("taskInput").value.trim();
      if (tool === "analyze_stellar_account") {
        return { account_id: val.startsWith("G") ? val : (state.payerPublicKey || "") };
      }
      return { task: val || "Audit Stellar Testnet x402 settlement flow", max_steps: 4 };
    }

    $("btnFaucet").onclick = async () => {
      $("btnFaucet").disabled = true;
      setOutput('<span class="pill-warn">Funding ephemeral Testnet payer via Friendbot...</span>', { step: 1 });
      try {
        const res = await fetch("/api/demo/faucet", { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || data.error || "Friendbot failed");
        state.sessionId = data.sessionId;
        state.payerPublicKey = data.payerPublicKey;
        $("payer").textContent = data.payerPublicKey;
        setOutput('<span class="pill-ok">Step 1 OK:</span> Testnet agent funded with 10,000 XLM.', data);
      } catch (e) {
        setOutput('<span class="pill-err">Step 1 Error:</span> ' + e.message, { error: e.message });
      } finally {
        $("btnFaucet").disabled = false;
      }
    };

    $("btnChallenge").onclick = async () => {
      const tool = $("tool").value;
      setOutput('<span class="pill-warn">Calling protected MCP tool without payment proof...</span>', { step: 2, tool });
      const res = await fetch("/api/tools/" + encodeURIComponent(tool), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(toolPayload()),
      });
      const data = await res.json();
      if (res.status === 402 && data.challenge) {
        state.challenge = data.challenge;
        $("challengeId").textContent = data.challenge.challengeId + " (memo=" + data.challenge.memo + ")";
        $("btnSettle").disabled = !state.sessionId;
        setOutput('<span class="pill-warn">Step 2 OK (HTTP 402 Payment Required):</span> Challenge issued with unique memo nonce.', data);
      } else {
        setOutput('<span class="pill-err">Unexpected HTTP ' + res.status + '</span>', data);
      }
    };

    $("btnSettle").onclick = async () => {
      if (!state.sessionId || !state.challenge) return;
      $("btnSettle").disabled = true;
      setOutput('<span class="pill-warn">Signing & broadcasting real Stellar Testnet payment (~5s finality)...</span>', { step: 3 });
      try {
        const res = await fetch("/api/demo/settle", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId: state.sessionId, challengeId: state.challenge.challengeId }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || data.error || "Settlement failed");
        state.txHash = data.payment.txHash;
        $("txHash").innerHTML = '<a href="' + data.payment.explorerUrl + '" target="_blank" rel="noreferrer">' + state.txHash + '</a>';
        $("btnUnlock").disabled = false;
        setOutput(
          '<span class="pill-ok">Step 3 OK (On-Chain Settled):</span> ' +
          '<a href="' + data.payment.explorerUrl + '" target="_blank" rel="noreferrer">View on Stellar Expert Testnet ↗</a>',
          data
        );
      } catch (e) {
        setOutput('<span class="pill-err">Step 3 Error:</span> ' + e.message, { error: e.message });
      } finally {
        $("btnSettle").disabled = false;
      }
    };

    $("btnUnlock").onclick = async () => {
      if (!state.challenge || !state.txHash) return;
      const tool = state.challenge.tool;
      setOutput('<span class="pill-warn">Verifying transaction on Horizon Testnet & unlocking MCP tool...</span>', { step: 4 });
      const res = await fetch("/api/tools/" + encodeURIComponent(tool), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment-Proof": JSON.stringify({ txHash: state.txHash, challengeId: state.challenge.challengeId }),
        },
        body: JSON.stringify(toolPayload()),
      });
      const data = await res.json();
      if (res.ok) {
        $("btnReplay").disabled = false;
        setOutput(
          '<span class="pill-ok">Step 4 OK (HTTP 200 Unlocked):</span> Verified via Horizon Testnet. ' +
          '<a href="' + data.receipt.explorerUrl + '" target="_blank" rel="noreferrer">Receipt Tx ↗</a>',
          data
        );
      } else {
        setOutput('<span class="pill-err">Step 4 Failed (HTTP ' + res.status + '):</span>', data);
      }
    };

    $("btnReplay").onclick = async () => {
      if (!state.challenge || !state.txHash) return;
      const tool = state.challenge.tool;
      setOutput('<span class="pill-warn">Re-submitting spent txHash to verify replay protection...</span>', { step: 5 });
      const res = await fetch("/api/tools/" + encodeURIComponent(tool), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment-Proof": JSON.stringify({ txHash: state.txHash, challengeId: state.challenge.challengeId }),
        },
        body: JSON.stringify(toolPayload()),
      });
      const data = await res.json();
      if (res.status === 409) {
        setOutput('<span class="pill-ok">Step 5 OK (HTTP 409 Replay Blocked):</span> Spent txHash rejected as expected.', data);
      } else {
        setOutput('<span class="pill-err">Unexpected HTTP ' + res.status + '</span>', data);
      }
    };
  </script>
</body>
</html>`;
}
