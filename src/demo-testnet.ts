import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createStellarGateMcpServer, StellarGateToolRuntime } from "./mcp-server.js";
import {
  DEFAULT_FRIENDBOT_URL,
  fundWithFriendbot,
  generateTestnetKeypair,
  StellarHorizonClient,
  submitTestnetPayment,
} from "./stellar-client.js";
import type { X402Challenge } from "./types.js";
import { DEFAULT_HORIZON_TESTNET_URL, StellarX402Gateway } from "./x402-gateway.js";

function parseToolText(result: unknown): Record<string, unknown> {
  const obj = result as { content?: Array<{ type: string; text?: string }> };
  const items = obj.content ?? [];
  const first = items.find((c) => c.type === "text" && typeof c.text === "string");
  if (!first?.text) throw new Error("Empty MCP tool response");
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function runAutonomousTestnetDemo(): Promise<void> {
  const horizonUrl = process.env.STELLAR_HORIZON_URL || DEFAULT_HORIZON_TESTNET_URL;
  const friendbotUrl = process.env.STELLAR_FRIENDBOT_URL || DEFAULT_FRIENDBOT_URL;

  console.log("=== StellarGate MCP — Autonomous Testnet x402 Agent E2E ===");
  console.log(`Horizon: ${horizonUrl}`);

  // 1. Generate ephemeral Testnet keypairs (merchant + autonomous payer agent)
  const merchant = generateTestnetKeypair();
  const payer = generateTestnetKeypair();
  console.log(`\n[1/6] Ephemeral Testnet Keypairs Generated`);
  console.log(`  Merchant (PayTo): ${merchant.publicKey}`);
  console.log(`  Payer Agent:      ${payer.publicKey}`);

  // 2. Fund both accounts via Stellar Testnet Friendbot
  console.log(`\n[2/6] Funding Merchant & Payer via Friendbot...`);
  const [merchantFund, payerFund] = await Promise.all([
    fundWithFriendbot(merchant.publicKey, friendbotUrl),
    fundWithFriendbot(payer.publicKey, friendbotUrl),
  ]);
  console.log(`  Merchant Friendbot: ${merchantFund.message}`);
  console.log(`  Payer Friendbot:    ${payerFund.message}`);

  // 3. Wire real MCP Client <-> MCP Server over InMemoryTransport
  const horizonClient = new StellarHorizonClient(horizonUrl);
  const gateway = new StellarX402Gateway({
    destination: merchant.publicKey,
    horizonClient,
    horizonUrl,
  });
  const runtime = new StellarGateToolRuntime(gateway, horizonClient);
  const mcpServer = createStellarGateMcpServer(runtime);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: "autonomous-x402-agent", version: "0.1.0" });
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

  // 4. Trigger 402 Payment Required on metered MCP tool (analyze_stellar_account)
  console.log(`\n[3/6] Calling MCP tool 'analyze_stellar_account' WITHOUT payment proof...`);
  const unpaidRes = await mcpClient.callTool({
    name: "analyze_stellar_account",
    arguments: { account_id: payer.publicKey },
  });
  const unpaidBody = parseToolText(unpaidRes);
  if (unpaidBody.http_status !== 402 || !unpaidBody.challenge) {
    throw new Error(`Expected HTTP 402 challenge, got: ${JSON.stringify(unpaidBody)}`);
  }
  const challenge = unpaidBody.challenge as X402Challenge;
  console.log(`  Received HTTP 402 Payment Required!`);
  console.log(`  Challenge ID: ${challenge.challengeId}`);
  console.log(`  Amount:       ${challenge.amount} ${challenge.asset.code}`);
  console.log(`  Memo Nonce:   ${challenge.memo}`);
  console.log(`  Expires At:   ${challenge.expiresAt}`);

  // 5. Sign and broadcast real Stellar Testnet payment
  console.log(`\n[4/6] Signing & broadcasting real Stellar Testnet payment...`);
  const payment = await submitTestnetPayment({
    secretKey: payer.secretKey,
    destination: challenge.destination,
    amount: challenge.amount,
    asset: challenge.asset,
    memo: challenge.memo,
    horizonUrl,
  });
  console.log(`  Settled on Ledger: ${payment.ledger}`);
  console.log(`  Transaction Hash:  ${payment.txHash}`);
  console.log(`  Stellar Expert:    ${payment.explorerUrl}`);

  // 6. Retry MCP tool with _meta.paymentProof -> verify via Horizon & unlock
  console.log(`\n[5/6] Retrying MCP tool with _meta.paymentProof...`);
  const paidRes = await mcpClient.callTool({
    name: "analyze_stellar_account",
    arguments: { account_id: payer.publicKey },
    _meta: {
      paymentProof: {
        txHash: payment.txHash,
        challengeId: challenge.challengeId,
      },
    },
  });
  const paidBody = parseToolText(paidRes);
  if (paidRes.isError || paidBody.http_status !== 200) {
    throw new Error(`Expected unlocked 200 response, got: ${JSON.stringify(paidBody)}`);
  }
  const analysis = paidBody.result as {
    accountId: string;
    riskAndReadinessSummary: { xlmBalance: string; x402Ready: boolean };
    recentTransactions: unknown[];
  };
  console.log(`  UNLOCKED (HTTP 200)!`);
  console.log(`  Analyzed Account: ${analysis.accountId}`);
  console.log(`  Live XLM Balance: ${analysis.riskAndReadinessSummary.xlmBalance} XLM`);
  console.log(`  x402 Ready:       ${analysis.riskAndReadinessSummary.x402Ready}`);
  console.log(`  Recent Txs Seen:  ${analysis.recentTransactions.length}`);

  // 7. Replay attack test: re-submit the exact same txHash -> must be rejected!
  console.log(`\n[6/6] Testing replay attack with spent txHash...`);
  const replayRes = await mcpClient.callTool({
    name: "analyze_stellar_account",
    arguments: { account_id: payer.publicKey },
    _meta: {
      paymentProof: {
        txHash: payment.txHash,
        challengeId: challenge.challengeId,
      },
    },
  });
  const replayBody = parseToolText(replayRes);
  if (!replayRes.isError || replayBody.code !== "REPLAY_DETECTED") {
    throw new Error(`Expected REPLAY_DETECTED, got: ${JSON.stringify(replayBody)}`);
  }
  console.log(`  REPLAY BLOCKED (HTTP ${replayBody.http_status}, code=${replayBody.code})!`);
  console.log(`  Reason: ${replayBody.reason}`);

  await Promise.all([mcpClient.close(), mcpServer.close()]);
  console.log(`\n=== E2E PASSED ===`);
  console.log(`Proof Link: ${payment.explorerUrl}`);
}

runAutonomousTestnetDemo().catch((err) => {
  console.error("\n[demo:testnet] FAILED:", err);
  process.exit(1);
});
