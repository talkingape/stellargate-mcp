import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createStellarGateMcpServer, StellarGateToolRuntime } from "./mcp-server.js";
import {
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

async function main(): Promise<void> {
  const horizonUrl = process.env.STELLAR_HORIZON_URL || DEFAULT_HORIZON_TESTNET_URL;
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
  const server = createStellarGateMcpServer(runtime);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[stellargate-mcp] MCP stdio server ready (network=stellar:testnet, destination=${destination})`);
}

main().catch((err) => {
  console.error("[stellargate-mcp] Fatal stdio error:", err);
  process.exit(1);
});
