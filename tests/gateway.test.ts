import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createStellarGateHttpServer } from "../src/http-server.js";
import { createStellarGateMcpServer, StellarGateToolRuntime } from "../src/mcp-server.js";
import type { AccountAnalysisReport } from "../src/stellar-client.js";
import { generateTestnetKeypair } from "../src/stellar-client.js";
import type {
  HorizonOperationRecord,
  HorizonTransactionRecord,
  HorizonVerifierClient,
  StellarAssetSpec,
} from "../src/types.js";
import {
  FileReplayStore,
  NATIVE_XLM,
  parseStroops,
  StellarX402Gateway,
} from "../src/x402-gateway.js";

const MERCHANT = generateTestnetKeypair().publicKey;
const PAYER = generateTestnetKeypair().publicKey;
const ISSUER = generateTestnetKeypair().publicKey;
const TX_HASH_A = "a".repeat(64);
const TX_HASH_B = "b".repeat(64);
const TX_HASH_C = "c".repeat(64);

class FakeHorizonClient implements HorizonVerifierClient {
  public readonly txs = new Map<string, HorizonTransactionRecord>();
  public readonly ops = new Map<string, HorizonOperationRecord[]>();

  setTx(tx: HorizonTransactionRecord, operations: HorizonOperationRecord[]): void {
    this.txs.set(tx.hash.toLowerCase(), tx);
    this.ops.set(tx.hash.toLowerCase(), operations);
  }

  async getTransaction(txHash: string): Promise<HorizonTransactionRecord | null> {
    return this.txs.get(txHash.toLowerCase()) ?? null;
  }

  async getTransactionOperations(txHash: string): Promise<HorizonOperationRecord[]> {
    return this.ops.get(txHash.toLowerCase()) ?? [];
  }

  async analyzeAccount(accountId: string): Promise<AccountAnalysisReport> {
    return {
      accountId,
      network: "stellar:testnet",
      exists: true,
      sequence: "12345",
      subentryCount: 0,
      balances: [{ asset: "XLM", balance: "9999.5000000" }],
      signersCount: 1,
      recentTransactions: [],
      riskAndReadinessSummary: {
        hasNativeXlm: true,
        xlmBalance: "9999.5000000",
        multiAssetEnabled: false,
        x402Ready: true,
        notes: ["Mock analysis"],
      },
      fetchedAt: new Date().toISOString(),
    };
  }
}

describe("parseStroops", () => {
  it("parses exact Stellar amounts without floating-point error", () => {
    assert.equal(parseStroops("0.5"), 5_000_000n);
    assert.equal(parseStroops("0.5000000"), 5_000_000n);
    assert.equal(parseStroops("1"), 10_000_000n);
    assert.equal(parseStroops("0.0000001"), 1n);
    assert.equal(parseStroops("123.4567891"), 1_234_567_891n);
  });

  it("rejects negative or over-precision amounts", () => {
    assert.throws(() => parseStroops("-1"));
    assert.throws(() => parseStroops("0.12345678"));
    assert.throws(() => parseStroops("abc"));
  });
});

describe("StellarX402Gateway", () => {
  it("issues valid challenges with unique <=28-byte memo nonces", () => {
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({ destination: MERCHANT, horizonClient: horizon });
    const c1 = gw.issueChallenge("analyze_stellar_account", "0.5000000");
    const c2 = gw.issueChallenge("analyze_stellar_account", "0.5000000");

    assert.equal(c1.network, "stellar:testnet");
    assert.equal(c1.destination, MERCHANT);
    assert.notEqual(c1.challengeId, c2.challengeId);
    assert.notEqual(c1.memo, c2.memo);
    assert.ok(Buffer.byteLength(c1.memo, "utf-8") <= 28);
  });

  it("verifies valid native XLM payment and blocks replay", async () => {
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({ destination: MERCHANT, horizonClient: horizon });
    const ch = gw.issueChallenge("analyze_stellar_account", "0.5000000", NATIVE_XLM);

    horizon.setTx(
      {
        hash: TX_HASH_A,
        successful: true,
        ledger: 900001,
        source_account: PAYER,
        memo_type: "text",
        memo: ch.memo,
      },
      [
        {
          id: "op1",
          type: "payment",
          from: PAYER,
          to: MERCHANT,
          amount: "0.5000000",
          asset_type: "native",
        },
      ],
    );

    const res = await gw.verifyPayment({ txHash: TX_HASH_A }, "analyze_stellar_account");
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.payer, PAYER);
      assert.equal(res.amountPaid, "0.5000000");
      assert.equal(res.ledger, 900001);
      assert.ok(res.explorerUrl.endsWith(TX_HASH_A));
    }

    const replay = await gw.verifyPayment({ txHash: TX_HASH_A }, "analyze_stellar_account");
    assert.equal(replay.ok, false);
    if (!replay.ok) {
      assert.equal(replay.code, "REPLAY_DETECTED");
    }
  });

  it("verifies issued Stellar asset payments (e.g. USDC)", async () => {
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({ destination: MERCHANT, horizonClient: horizon });
    const usdc: StellarAssetSpec = { type: "credit_alphanum4", code: "USDC", issuer: ISSUER };
    const ch = gw.issueChallenge("run_agent_workflow", "0.2500000", usdc);

    horizon.setTx(
      {
        hash: TX_HASH_B,
        successful: true,
        ledger: 900002,
        source_account: PAYER,
        memo_type: "text",
        memo: ch.memo,
      },
      [
        {
          id: "op2",
          type: "payment",
          from: PAYER,
          to: MERCHANT,
          amount: "0.3000000",
          asset_type: "credit_alphanum4",
          asset_code: "USDC",
          asset_issuer: ISSUER,
        },
      ],
    );

    const res = await gw.verifyPayment(
      { txHash: TX_HASH_B, challengeId: ch.challengeId },
      "run_agent_workflow",
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.assetCode, "USDC");
      assert.equal(res.amountPaid, "0.3000000");
    }
  });

  it("rejects expired challenges, wrong memo, underpayment, wrong destination, failed tx, and tool mismatch", async () => {
    let now = 1_700_000_000_000;
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({
      destination: MERCHANT,
      horizonClient: horizon,
      defaultTtlSeconds: 60,
      nowFn: () => now,
    });

    // 1. Invalid tx hash
    const badHash = await gw.verifyPayment({ txHash: "not-a-hash" }, "run_agent_workflow");
    assert.equal(badHash.ok, false);
    if (!badHash.ok) assert.equal(badHash.code, "INVALID_TX_HASH");

    // 2. Tx not found
    const missing = await gw.verifyPayment({ txHash: TX_HASH_A }, "run_agent_workflow");
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, "TX_NOT_FOUND");

    // 3. Failed tx
    const ch1 = gw.issueChallenge("run_agent_workflow", "1.0000000");
    horizon.setTx(
      { hash: TX_HASH_A, successful: false, ledger: 1, source_account: PAYER, memo_type: "text", memo: ch1.memo },
      [],
    );
    const failed = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "run_agent_workflow");
    assert.equal(failed.ok, false);
    if (!failed.ok) assert.equal(failed.code, "TX_FAILED");

    // 4. Memo mismatch
    horizon.setTx(
      { hash: TX_HASH_A, successful: true, ledger: 1, source_account: PAYER, memo_type: "text", memo: "x402:wrongmemo" },
      [{ id: "op", type: "payment", from: PAYER, to: MERCHANT, amount: "1.0000000", asset_type: "native" }],
    );
    const badMemo = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "run_agent_workflow");
    assert.equal(badMemo.ok, false);
    if (!badMemo.ok) assert.equal(badMemo.code, "MEMO_MISMATCH");

    // 5. Underpayment
    horizon.setTx(
      { hash: TX_HASH_A, successful: true, ledger: 1, source_account: PAYER, memo_type: "text", memo: ch1.memo },
      [{ id: "op", type: "payment", from: PAYER, to: MERCHANT, amount: "0.9999999", asset_type: "native" }],
    );
    const underpaid = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "run_agent_workflow");
    assert.equal(underpaid.ok, false);
    if (!underpaid.ok) assert.equal(underpaid.code, "PAYMENT_OPERATION_NOT_FOUND");

    // 6. Wrong destination
    horizon.setTx(
      { hash: TX_HASH_A, successful: true, ledger: 1, source_account: PAYER, memo_type: "text", memo: ch1.memo },
      [{ id: "op", type: "payment", from: PAYER, to: PAYER, amount: "2.0000000", asset_type: "native" }],
    );
    const wrongDest = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "run_agent_workflow");
    assert.equal(wrongDest.ok, false);
    if (!wrongDest.ok) assert.equal(wrongDest.code, "PAYMENT_OPERATION_NOT_FOUND");

    // 7. Tool mismatch
    const toolMismatch = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "analyze_stellar_account");
    assert.equal(toolMismatch.ok, false);
    if (!toolMismatch.ok) assert.equal(toolMismatch.code, "TOOL_MISMATCH");

    // 8. Expired challenge
    now += 61_000;
    const expired = await gw.verifyPayment({ txHash: TX_HASH_A, challengeId: ch1.challengeId }, "run_agent_workflow");
    assert.equal(expired.ok, false);
    if (!expired.ok) assert.equal(expired.code, "CHALLENGE_EXPIRED");
  });

  it("persists replay protection across restarts with FileReplayStore", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stellargate-test-"));
    const storePath = path.join(tmpDir, "replays.json");
    try {
      const horizon = new FakeHorizonClient();
      const gw1 = new StellarX402Gateway({
        destination: MERCHANT,
        horizonClient: horizon,
        replayStore: new FileReplayStore(storePath),
      });
      const ch = gw1.issueChallenge("run_agent_workflow", "1.0000000");
      horizon.setTx(
        { hash: TX_HASH_C, successful: true, ledger: 12, source_account: PAYER, memo_type: "text", memo: ch.memo },
        [{ id: "op", type: "payment", from: PAYER, to: MERCHANT, amount: "1.0000000", asset_type: "native" }],
      );
      const first = await gw1.verifyPayment({ txHash: TX_HASH_C }, "run_agent_workflow");
      assert.equal(first.ok, true);

      // Simulate restart with fresh gateway instance reading same file
      const gw2 = new StellarX402Gateway({
        destination: MERCHANT,
        horizonClient: horizon,
        replayStore: new FileReplayStore(storePath),
      });
      const second = await gw2.verifyPayment({ txHash: TX_HASH_C }, "run_agent_workflow");
      assert.equal(second.ok, false);
      if (!second.ok) assert.equal(second.code, "REPLAY_DETECTED");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("MCP Server & HTTP Gateway Integration", () => {
  it("completes 402 -> pay -> unlock -> replay-block over MCP InMemoryTransport", async () => {
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({ destination: MERCHANT, horizonClient: horizon });
    const runtime = new StellarGateToolRuntime(gw, horizon);
    const server = createStellarGateMcpServer(runtime);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "unit-test-client", version: "0.1.0" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Free discovery tool
    const listRes = await client.callTool({ name: "list_metered_tools", arguments: {} });
    assert.equal(listRes.isError, false);

    // Unpaid metered tool -> 402 challenge
    const unpaid = await client.callTool({
      name: "run_agent_workflow",
      arguments: { task: "Verify MCP x402 flow", max_steps: 3 },
    });
    assert.equal(unpaid.isError, true);
    const unpaidText = (unpaid.content as Array<{ text: string }>)[0].text;
    const unpaidJson = JSON.parse(unpaidText);
    assert.equal(unpaidJson.http_status, 402);

    const ch = unpaidJson.challenge;
    horizon.setTx(
      { hash: TX_HASH_A, successful: true, ledger: 500, source_account: PAYER, memo_type: "text", memo: ch.memo },
      [{ id: "op", type: "payment", from: PAYER, to: MERCHANT, amount: "1.0000000", asset_type: "native" }],
    );

    // Retry with _meta.paymentProof -> unlocked 200
    const paid = await client.callTool({
      name: "run_agent_workflow",
      arguments: { task: "Verify MCP x402 flow", max_steps: 3 },
      _meta: { paymentProof: { txHash: TX_HASH_A, challengeId: ch.challengeId } },
    });
    assert.equal(paid.isError, false);
    const paidJson = JSON.parse((paid.content as Array<{ text: string }>)[0].text);
    assert.equal(paidJson.http_status, 200);
    assert.equal(paidJson.result.stepsExecuted, 3);

    // Replay -> blocked 409
    const replay = await client.callTool({
      name: "run_agent_workflow",
      arguments: { task: "Verify MCP x402 flow", max_steps: 3 },
      _meta: { paymentProof: { txHash: TX_HASH_A, challengeId: ch.challengeId } },
    });
    assert.equal(replay.isError, true);
    const replayJson = JSON.parse((replay.content as Array<{ text: string }>)[0].text);
    assert.equal(replayJson.code, "REPLAY_DETECTED");

    await Promise.all([client.close(), server.close()]);
  });

  it("serves Playground HTML, /health, HTTP 402 with headers, unlock 200, and replay 409", async () => {
    const horizon = new FakeHorizonClient();
    const gw = new StellarX402Gateway({ destination: MERCHANT, horizonClient: horizon });
    const runtime = new StellarGateToolRuntime(gw, horizon);
    const httpServer = createStellarGateHttpServer({ runtime });

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const addr = httpServer.address();
    assert.ok(addr && typeof addr === "object");
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const health = await fetch(`${baseUrl}/health`);
      assert.equal(health.status, 200);
      const healthJson = (await health.json()) as { ok: boolean; network: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.network, "stellar:testnet");

      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes("StellarGate MCP"));

      const r402 = await fetch(`${baseUrl}/api/tools/analyze_stellar_account`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_id: PAYER }),
      });
      assert.equal(r402.status, 402);
      assert.equal(r402.headers.get("x-payment-required"), "stellar-x402-v2");
      assert.ok(r402.headers.get("www-authenticate")?.includes("stellar:testnet"));
      const body402 = (await r402.json()) as { challenge: { challengeId: string; memo: string } };

      horizon.setTx(
        {
          hash: TX_HASH_B,
          successful: true,
          ledger: 777,
          source_account: PAYER,
          memo_type: "text",
          memo: body402.challenge.memo,
        },
        [{ id: "op", type: "payment", from: PAYER, to: MERCHANT, amount: "0.5000000", asset_type: "native" }],
      );

      const r200 = await fetch(`${baseUrl}/api/tools/analyze_stellar_account`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment-Proof": JSON.stringify({
            txHash: TX_HASH_B,
            challengeId: body402.challenge.challengeId,
          }),
        },
        body: JSON.stringify({ account_id: PAYER }),
      });
      assert.equal(r200.status, 200);
      const body200 = (await r200.json()) as { ok: boolean; receipt: { txHash: string } };
      assert.equal(body200.ok, true);
      assert.equal(body200.receipt.txHash, TX_HASH_B);

      const r409 = await fetch(`${baseUrl}/api/tools/analyze_stellar_account`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Payment-Proof": TX_HASH_B,
        },
        body: JSON.stringify({ account_id: PAYER }),
      });
      assert.equal(r409.status, 409);
    } finally {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });
});
