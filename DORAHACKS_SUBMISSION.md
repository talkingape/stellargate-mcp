# StellarGate MCP (`stellargate-mcp`) — DoraHacks Submission Pack

- **Hackathon**: **Stellar Hacks: Full Orbit** (`2026-12-14 08:00 UTC` – `2026-12-29 12:00 UTC`)
- **Prize Pool**: `$10,000` in XLM
- **Project Name**: **StellarGate MCP** (`stellargate-mcp`)
- **Tagline**: *Pay-per-call AI Agent monetization gateway bridging HTTP 402 / x402 v2, Model Context Protocol (MCP), and real Stellar Testnet on-chain settlement.*
- **Target Track / Bounties**: AI Agents & Micropayments / x402 Protocol / Developer Infrastructure on Stellar Protocol 30 ("Bell")
- **GitHub Repository**: https://github.com/talkingape/stellargate-mcp
- **License**: MIT (`LICENSE`)
- **Demo Video**: `stellargate-mcp-demo.mp4` (1080p H.264/AAC walkthrough with live Judge Playground & Testnet proof)

---

## 1. Problem Statement & Motivation

Autonomous AI agents increasingly rely on **Model Context Protocol (MCP)** servers to access live blockchain analytics, external APIs, and multi-step orchestration tools. However, monetizing MCP tools today forces tool providers into brittle API keys, monthly SaaS subscriptions, or credit-card billing flows that autonomous agents cannot self-provision—while EVM micropayment rails suffer from unpredictable gas spikes and confirmation delays.

**StellarGate MCP** solves this by turning any MCP tool or HTTP endpoint into a **zero-custody, pay-per-call x402 v2 endpoint settled natively on Stellar**:
- **~5-second deterministic finality** and **100-stroop base fees** make sub-dollar tool calls economically viable.
- **Native 28-byte `Memo.text` nonces** (`x402:<16-hex>`) cryptographically bind each on-chain transaction to a single tool challenge without smart-contract overhead.
- **Multi-asset native support** accepts both native `XLM` and issued Stellar assets (`credit_alphanum4` / `credit_alphanum12`, e.g., `USDC`) using exact `BigInt` stroop arithmetic (`10,000,000` stroops = `1` unit).
- **Zero-custody verification** queries Stellar Horizon directly (`@stellar/stellar-sdk` `^17.4.0`) and enforces persistent anti-replay protection (`MemoryReplayStore` / `FileReplayStore`).

---

## 2. System Architecture

```text
+-----------------------+       1. Call metered MCP tool / HTTP POST       +------------------------------------+
|  AI Agent / MCP Client| -----------------------------------------------> |       StellarGate MCP Server       |
|  or Judge Playground  | <----------------------------------------------- |  src/mcp-server.ts + http-server.ts|
+-----------------------+    2. HTTP 402 Payment Required + x402 v2        +------------------+-----------------+
            |                   (destination, amount, asset, memo nonce)                      |
            |                                                                                 |
            | 3. Sign & broadcast Stellar Testnet payment                                     | 6. Verify tx.successful,
            |    with Memo.text("x402:<16-hex>")                                              |    destination, amount >= req,
            v                                                                                 |    asset & memo nonce
+-----------------------+                                                                     v
| Stellar Horizon       | <-------------------------------------------------------------------+
| Testnet (Protocol 30) | ---- 4. Confirmed txHash (~5s finality) ---> Agent retries with X-Payment-Proof
+-----------------------+                                              or MCP _meta.paymentProof
                                                                                  |
                                                                                  v
                                                                   +-----------------------------+
                                                                   | Anti-Replay Settlement Store|
                                                                   | Memory / FileReplayStore    |
                                                                   | (1st use -> HTTP 200 Unlock |
                                                                   |  Reuse   -> HTTP 409 Block) |
                                                                   +-----------------------------+
```

```mermaid
sequenceDiagram
    participant Agent as AI Agent / MCP Client / Judge Playground
    participant Gate as StellarGate MCP + HTTP x402 Gateway
    participant Horizon as Stellar Horizon Testnet
    participant Store as Anti-Replay Store

    Agent->>Gate: 1. Call metered tool (no payment proof)
    Gate-->>Agent: 2. HTTP 402 Payment Required (destination, amount, asset, memo nonce, expiresAt)
    Agent->>Horizon: 3. Submit Stellar Testnet payment with Memo.text("x402:<16-hex>")
    Horizon-->>Agent: 4. Confirmed txHash (~5s ledger finality)
    Agent->>Gate: 5. Retry tool with X-Payment-Proof / MCP _meta.paymentProof
    Gate->>Store: 6. Check txHash not previously consumed
    Gate->>Horizon: 7. Verify tx.successful, destination, BigInt stroops >= required, asset & memo
    Horizon-->>Gate: 8. Verified on-chain transaction & payment operation
    Gate->>Store: 9. Record spent txHash + mark challenge settled
    Gate-->>Agent: 10. HTTP 200 Unlocked tool result + Stellar Expert receipt
    Agent->>Gate: 11. Replay same txHash
    Gate-->>Agent: 12. HTTP 409 Conflict (REPLAY_DETECTED)
```

---

## 3. Repository Structure & Verified Implementation

| Path | Role |
|---|---|
| `src/x402-gateway.ts` | Core `StellarX402Gateway`, `parseStroops` (`BigInt`), x402 v2 challenge issuance (`x402:<16-hex>` 21-byte memo nonce), Horizon tx/op verification, `MemoryReplayStore` & `FileReplayStore`. |
| `src/mcp-server.ts` | `@modelcontextprotocol/sdk` `McpServer` (`stellargate-mcp` v0.1.0), `METERED_TOOL_CATALOG`, `StellarGateToolRuntime`, `_meta.paymentProof` / `payment_proof` extraction. |
| `src/stdio.ts` | Standard MCP `StdioServerTransport` entrypoint (`npm run mcp:stdio`) for Claude Desktop, Cursor, and MCP-compatible agents. |
| `src/http-server.ts` | Zero-bundler HTTP x402 API + **Judge Web Playground** UI (`GET /`, `GET /health`, `GET /api/tools`, `POST /api/challenge`, `POST /api/tools/:name`, `POST /api/demo/faucet`, `POST /api/demo/settle`). |
| `src/stellar-client.ts` | `@stellar/stellar-sdk` `^17.4.0` Horizon Testnet client, Friendbot faucet helper, Testnet payment submission, and live account analyzer. |
| `src/demo-testnet.ts` | Zero-config autonomous paying MCP agent CLI (`npm run demo:testnet`) over `InMemoryTransport`. |
| `src/index.ts` | Library barrel exports + HTTP Gateway server launcher (`npm run dev` / `npm start`, default `http://127.0.0.1:4020`). |
| `tests/gateway.test.ts` | 9-test deterministic unit & integration suite (`node:test`) covering `parseStroops`, native `XLM` & issued `USDC` verification, all 8 rejection/error paths, `FileReplayStore` persistence, MCP `InMemoryTransport`, and HTTP Gateway `402 -> 200 -> 409`. |

---

## 4. Complete MCP Tools & Judge Playground Overview

### Registered MCP Tools (`src/mcp-server.ts`)

| Tool Name | Pricing | Category | Description |
|---|---|---|---|
| `list_metered_tools` | Free (`0 XLM`) | `discovery` | Lists all MCP tools, Stellar Testnet x402 pricing, merchant destination, and live gateway stats. |
| `get_payment_challenge` | Free (`0 XLM`) | `discovery` | Pre-issues an x402 v2 payment challenge (`challengeId`, `destination`, `amount`, `asset`, unique `memo` nonce, `expiresAt`) for `analyze_stellar_account` or `run_agent_workflow`. |
| `analyze_stellar_account` | `0.5000000 XLM` | `onchain-analytics` | Pay-per-call live Stellar Testnet account, balance, signer, and recent transaction analyzer via Horizon API. Accepts proof via `_meta.paymentProof` or `payment_proof`. |
| `run_agent_workflow` | `1.0000000 XLM` | `agent-orchestration` | Pay-per-call metered multi-step AI agent workflow orchestrator (`max_steps`: 2–6) returning a deterministic execution trace and on-chain settlement receipt. |

### Judge Web Playground (`GET /` on `src/http-server.ts`)

A zero-bundler interactive browser UI enabling DoraHacks judges to execute the complete 5-step lifecycle with one click per step:
1. **Fund Testnet Agent (Friendbot)** (`POST /api/demo/faucet`) — Mints an ephemeral in-memory Testnet keypair and funds it with 10,000 Testnet XLM via Friendbot.
2. **Call Tool (Expect 402)** (`POST /api/tools/:name`) — Invokes the selected metered tool without proof, returning `HTTP 402 Payment Required`, `X-Payment-Required: stellar-x402-v2`, `WWW-Authenticate: X402 ...`, and the JSON challenge payload.
3. **Settle on Stellar Testnet** (`POST /api/demo/settle`) — Signs and broadcasts a real Stellar Testnet payment matching the exact destination, amount, asset, and `Memo.text` nonce.
4. **Retry with `X-Payment-Proof`** (`POST /api/tools/:name`) — Submits the confirmed `txHash` + `challengeId`; Horizon verifies on-chain settlement and returns `HTTP 200` with the unlocked tool output and Stellar Expert receipt URL.
5. **Test Replay Attack (Expect 409)** (`POST /api/tools/:name`) — Re-submits the exact spent `txHash` and confirms `HTTP 409 Conflict` (`REPLAY_DETECTED`).

---

## 5. Verified Live Stellar Testnet Proofs

Both end-to-end flows (Autonomous MCP Agent CLI and HTTP x402 Judge Playground) were executed and confirmed on **Stellar Horizon Testnet** (`https://horizon-testnet.stellar.org`):

1. **Autonomous MCP Agent CLI (`analyze_stellar_account`, `0.5 XLM`)**
   - **Ledger**: `6242257`
   - **Transaction Hash**: `98856a184f1c29b09dea901bd6aea64c77b5ffa3eb6407dcb4c3fafb69b7b580`
   - **Stellar Expert Proof**: https://stellar.expert/explorer/testnet/tx/98856a184f1c29b09dea901bd6aea64c77b5ffa3eb6407dcb4c3fafb69b7b580
   - **Verified Flow**: `HTTP 402` challenge -> real Testnet `0.5 XLM` payment with `Memo.text` nonce -> `HTTP 200` live Horizon account analysis -> `HTTP 409 REPLAY_DETECTED`.

2. **HTTP Gateway & Judge Playground (`run_agent_workflow`, `1.0 XLM`)**
   - **Ledger**: `6242264`
   - **Transaction Hash**: `d20cb5cf2a55dd78c23706a6d637e3283270d61585597a9129d8a935e4164ca0`
   - **Stellar Expert Proof**: https://stellar.expert/explorer/testnet/tx/d20cb5cf2a55dd78c23706a6d637e3283270d61585597a9129d8a935e4164ca0
   - **Verified Flow**: `/health` `200` -> `/api/demo/faucet` Friendbot -> `HTTP 402` challenge -> `/api/demo/settle` on-chain `1.0 XLM` -> `HTTP 200` unlock via `X-Payment-Proof` -> `HTTP 409 REPLAY_DETECTED`.

---

## 6. Quickstart & Local Judge Verification Steps

**Requirements**: Node.js `>= 20` (verified on Node `v24.18.0`), npm.

```bash
git clone https://github.com/talkingape/stellargate-mcp.git
cd stellargate-mcp
npm install
npm run build
npm test
```

Expected test result: **9/9 tests passing across 3 suites** (`parseStroops`, `StellarX402Gateway`, `MCP Server & HTTP Gateway Integration`), zero external network required for unit/integration tests.

### Live Stellar Testnet Verification

```bash
# Option A: One-command autonomous paying MCP agent E2E
npm run demo:testnet

# Option B: Launch HTTP x402 Gateway + Judge Web Playground
PORT=4020 npm run dev
# Open http://127.0.0.1:4020 and run Steps 1 -> 5

# Option C: Launch MCP Server over stdio
npm run mcp:stdio
```

> **Proxy note**: If your environment requires an HTTP proxy to reach Stellar Horizon Testnet or Friendbot, prefix commands with:
> `NODE_USE_ENV_PROXY=1 HTTPS_PROXY=http://127.0.0.1:6152 HTTP_PROXY=http://127.0.0.1:6152`

### Optional Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4020` | HTTP Gateway & Judge Playground listen port |
| `HOST` | `127.0.0.1` | Bind host |
| `STELLAR_HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon Testnet endpoint |
| `STELLAR_FRIENDBOT_URL` | `https://friendbot.stellar.org` | Friendbot faucet endpoint |
| `STELLAR_DESTINATION` | Ephemeral `G...` keypair | Merchant public address receiving x402 payments |
| `REPLAY_STORE_PATH` | In-memory (`MemoryReplayStore`) | Optional JSON file path to enable persistent `FileReplayStore` |

---

## 7. Demo Video Walkthrough Outline (`stellargate-mcp-demo.mp4`)

- **0:00 – 0:18 | Architecture & Value Prop**: Overview of why AI agents need x402 + MCP on Stellar Protocol 30 (~5s finality, 100-stroop fees, native `Memo.text` nonces, zero-custody verification).
- **0:18 – 0:34 | Judge Playground Setup & HTTP 402 Challenge**: Funding an ephemeral Testnet payer agent and invoking `analyze_stellar_account` (`0.5 XLM`) without proof to inspect the `HTTP 402 Payment Required` payload and unique `x402:<hex>` memo nonce.
- **0:34 – 0:54 | On-Chain Settlement & Tool Unlock**: Settling the challenge on Stellar Testnet, retrying with `X-Payment-Proof`, receiving `HTTP 200` unlocked tool output and receipt, and demonstrating `HTTP 409 REPLAY_DETECTED` when replaying the spent `txHash`.
- **0:54 – 1:25 | Verified Testnet Proofs & Test Suite**: Displaying the two live Stellar Expert Testnet transaction proofs (`98856a18...` at Ledger `6242257` and `d20cb5cf...` at Ledger `6242264`), `npm run build` + `9/9` `npm test` verification, and closing CTA (`github.com/talkingape/stellargate-mcp`).

---

## 8. Final Manual Submission Checklist (DoraHacks)

- [ ] **Hackathon Page**: Open **Stellar Hacks: Full Orbit** on DoraHacks before **2026-12-29 12:00 UTC**.
- [ ] **Project Title & Tagline**: Paste `StellarGate MCP` and the tagline from the top of this document.
- [ ] **GitHub Repository**: Link `https://github.com/talkingape/stellargate-mcp` (verify public visibility and MIT `LICENSE`).
- [ ] **Demo Video**: Upload `stellargate-mcp-demo.mp4` (or host on YouTube/Loom and attach link).
- [ ] **Description & Architecture**: Paste Sections 1–6 (Problem Statement, Architecture, MCP Tools, Live Testnet Proof Links, Quickstart).
- [ ] **Stellar Testnet Proof Links**: Confirm both Stellar Expert links (`98856a18...` and `d20cb5cf...`) are included in the submission form.
- [ ] **Payout Wallet**: Confirm XLM-compatible receiving address / DoraHacks account details before final submission.
