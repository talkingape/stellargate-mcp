import { createStellarGateHttpServer } from "./http-server.js";
import { StellarGateToolRuntime } from "./mcp-server.js";
import {
  DEFAULT_FRIENDBOT_URL,
  fundWithFriendbot,
  generateTestnetKeypair,
  isValidStellarPublicKey,
  StellarHorizonClient,
} from "./stellar-client.js";
import {
  DEFAULT_HORIZON_TESTNET_URL,
  FileReplayStore,
  MemoryReplayStore,
  StellarX402Gateway,
} from "./x402-gateway.js";

export * from "./types.js";
export * from "./x402-gateway.js";
export * from "./stellar-client.js";
export * from "./mcp-server.js";
export * from "./http-server.js";

async function startServer(): Promise<void> {
  const horizonUrl = process.env.STELLAR_HORIZON_URL || DEFAULT_HORIZON_TESTNET_URL;
  const friendbotUrl = process.env.STELLAR_FRIENDBOT_URL || DEFAULT_FRIENDBOT_URL;
  const envDest = (process.env.STELLAR_DESTINATION || "").trim();
  const destination =
    envDest && isValidStellarPublicKey(envDest)
      ? envDest
      : generateTestnetKeypair().publicKey;

  const replayStore = process.env.REPLAY_STORE_PATH
    ? new FileReplayStore(process.env.REPLAY_STORE_PATH)
    : new MemoryReplayStore();

  const horizonClient = new StellarHorizonClient(horizonUrl);
  const gateway = new StellarX402Gateway({
    destination,
    horizonClient,
    horizonUrl,
    replayStore,
  });
  const runtime = new StellarGateToolRuntime(gateway, horizonClient);

  let merchantFunded = false;
  const ensureMerchantFunded = async () => {
    if (merchantFunded) return;
    const exists = await horizonClient.accountExists(destination);
    if (!exists) {
      await fundWithFriendbot(destination, friendbotUrl);
    }
    merchantFunded = true;
  };

  const port = Number(process.env.PORT || 4020);
  const host = process.env.HOST || "127.0.0.1";
  const server = createStellarGateHttpServer({
    runtime,
    friendbotUrl,
    ensureMerchantFunded,
  });

  server.listen(port, host, () => {
    console.log(`[stellargate-mcp] HTTP x402 Gateway + Judge Playground listening on http://${host}:${port}`);
    console.log(`[stellargate-mcp] Network: stellar:testnet | Merchant: ${destination}`);
  });
}

const isDirectRun =
  process.argv[1] &&
  (process.argv[1].endsWith("index.ts") || process.argv[1].endsWith("index.js"));

if (isDirectRun) {
  startServer().catch((err) => {
    console.error("[stellargate-mcp] Failed to start server:", err);
    process.exit(1);
  });
}
