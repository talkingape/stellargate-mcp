# StellarGate MCP (`stellargate-mcp`)

> **Stellar Hacks: Full Orbit** — Pay-Per-Call AI Agent Monetization Gateway combining **HTTP 402 / x402 v2**, **Model Context Protocol (MCP)**, and **real Stellar Testnet on-chain settlement** (`@stellar/stellar-sdk` 17.4+).

- **Repository**: https://github.com/talkingape/stellargate-mcp
- **License**: MIT

## Why Stellar + x402 + MCP?

AI agents using MCP tools need machine-native, zero-custody, per-call micropayments without credit cards, API key subscriptions, or high gas fees. Stellar's 2026 stack (**Protocol 30 "Bell"**, **JS SDK 17.4+**, ~5-second finality, 100-stroop base fee, native `Memo.text` nonce binding, and multi-asset support for `XLM` & issued assets like `USDC`) makes it an ideal settlement rail for x402-gated MCP servers.

## Architecture

```mermaid
sequenceDiagram
    participant Agent as AI Agent / Judge Playground
    participant MCP as StellarGate MCP / HTTP x402 Gateway
    participant Horizon as Stellar Horizon Testnet

    Agent->>MCP: 1. Call metered tool (no payment proof)
    MCP-->>Agent: 2. HTTP 402 Payment Required (destination, amount, asset, unique memo nonce, expiresAt)
    Agent->>Horizon: 3. Sign & submit Stellar Testnet payment with Memo.text(nonce)
    Horizon-->>Agent: 4. Confirmed txHash (~5s ledger finality)
    Agent->>MCP: 5. Retry tool with X-Payment-Proof / MCP _meta.paymentProof
    MCP->>Horizon: 6. Verify tx.successful, destination, amount >= required, asset, memo
    Horizon-->>MCP: 7. Verified on-chain transaction & payment operation
    MCP-->>Agent: 8. HTTP 200 Unlocked tool output + Stellar Expert receipt
    Agent->>MCP: 9. Replay same txHash
    MCP-->>Agent: 10. HTTP 409 Conflict (REPLAY_DETECTED)
```

## Key Features

1. **x402 Payment Gateway & Horizon Settlement Verifier (`src/x402-gateway.ts`)**
   - Emits x402 v2 challenges (`network: "stellar:testnet"`, `destination`, `amount`, `asset` supporting both native `XLM` and issued Stellar assets, unique 21-byte `Memo.text` anti-replay nonce `x402:<16-hex>`, and `expiresAt`).
   - Exact integer stroop arithmetic (`BigInt`) to prevent floating-point rounding bugs.
   - Verifies live transactions against Stellar Horizon Testnet: `successful === true`, destination match, `amount >= required`, asset match, memo nonce match, challenge expiry & tool match.
   - Replay protection via `MemoryReplayStore` or persistent `FileReplayStore` (`REPLAY_STORE_PATH`).
2. **Standard MCP Server (`src/mcp-server.ts`, `src/stdio.ts`)**
   - Built on `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport` / `InMemoryTransport`).
   - **Free discovery tools**: `list_metered_tools`, `get_payment_challenge`.
   - **Metered x402 tools**:
     - `analyze_stellar_account` (`0.5 XLM`): real-time Stellar Testnet account, balance, signer, threshold, and recent transaction analyzer via Horizon API.
     - `run_agent_workflow` (`1.0 XLM`): metered multi-step agent workflow orchestrator with settlement receipt.
   - Accepts proof via standard MCP `_meta.paymentProof` (or `payment_proof` argument fallback).
3. **Autonomous Paying Agent CLI (`src/demo-testnet.ts`)**
   - End-to-end zero-config Testnet script: generates ephemeral keypairs, funds via Friendbot, triggers 402, settles real Testnet XLM, verifies via Horizon, unlocks MCP tool, and verifies replay rejection.
4. **One-Click Judge Web Playground (`src/http-server.ts`, `src/index.ts`)**
   - Lightweight zero-bundler web UI + HTTP x402 API (`GET /`, `GET /health`, `GET /api/tools`, `POST /api/tools/:name`, `POST /api/demo/faucet`, `POST /api/demo/settle`) for DoraHacks judges to test the entire 5-step flow in a browser.

## Quick Start (Testnet Only)

```bash
git clone https://github.com/talkingape/stellargate-mcp.git
cd stellargate-mcp
npm install
npm run build
npm test
```

### 1. Run Autonomous Testnet E2E CLI

```bash
npm run demo:testnet
# If your network requires an HTTP proxy to reach Friendbot/Horizon:
# NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:<port> HTTP_PROXY=http://127.0.0.1:<port> npm run demo:testnet
```

### 2. Run HTTP x402 Gateway & Judge Web Playground

```bash
npm run dev
# Open http://127.0.0.1:4020 in your browser
```

### 3. Run MCP Server over stdio

```bash
npm run mcp:stdio
```

## Live Stellar Testnet Verification Evidence

Verified on Stellar Testnet (`https://horizon-testnet.stellar.org`) on **2026-12-14**:

- **CLI Autonomous MCP Agent E2E (`analyze_stellar_account`, 0.5 XLM)**
  - Ledger: `6242257`
  - Transaction Hash: `98856a184f1c29b09dea901bd6aea64c77b5ffa3eb6407dcb4c3fafb69b7b580`
  - Stellar Expert: https://stellar.expert/explorer/testnet/tx/98856a184f1c29b09dea901bd6aea64c77b5ffa3eb6407dcb4c3fafb69b7b580
  - Verified: HTTP 402 challenge -> real Testnet settlement -> HTTP 200 live Horizon account analysis -> HTTP 409 `REPLAY_DETECTED` on reuse.

- **HTTP Gateway & Judge Web Playground E2E (`run_agent_workflow`, 1.0 XLM)**
  - Ledger: `6242264`
  - Transaction Hash: `d20cb5cf2a55dd78c23706a6d637e3283270d61585597a9129d8a935e4164ca0`
  - Stellar Expert: https://stellar.expert/explorer/testnet/tx/d20cb5cf2a55dd78c23706a6d637e3283270d61585597a9129d8a935e4164ca0
  - Verified: `/health` 200 -> `/api/demo/faucet` Friendbot -> HTTP 402 challenge -> `/api/demo/settle` on-chain -> HTTP 200 unlock via `X-Payment-Proof` -> HTTP 409 `REPLAY_DETECTED`.

## Security & Scope Notes

- **Testnet Only**: Configured exclusively for `stellar:testnet` and Friendbot test XLM.
- **No Hardcoded Secrets**: Ephemeral Testnet keypairs are generated in memory at runtime for demos; no private keys are committed or written to disk.
