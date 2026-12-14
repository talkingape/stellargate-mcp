import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  HorizonOperationRecord,
  HorizonVerifierClient,
  PaymentProof,
  PaymentRequiredPayload,
  ReplayRecord,
  ReplayStore,
  StellarAssetSpec,
  VerificationResult,
  X402Challenge,
} from "./types.js";

const TX_HASH_RE = /^[0-9a-f]{64}$/i;
const STROOPS_PER_UNIT = 10_000_000n;
export const DEFAULT_HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const STELLAR_EXPERT_TESTNET_TX_BASE = "https://stellar.expert/explorer/testnet/tx/";

export const NATIVE_XLM: StellarAssetSpec = {
  type: "native",
  code: "XLM",
};

/**
 * Parse a Stellar decimal amount string (up to 7 decimal places) into integer stroops.
 * Avoids floating-point rounding bugs in payment verification.
 */
export function parseStroops(amount: string): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d{1,7})?$/.test(trimmed)) {
    throw new Error(`Invalid Stellar amount: "${amount}"`);
  }
  const [wholePart, fracPart = ""] = trimmed.split(".");
  const paddedFrac = fracPart.padEnd(7, "0");
  return BigInt(wholePart) * STROOPS_PER_UNIT + BigInt(paddedFrac);
}

export function formatAssetDescriptor(asset: StellarAssetSpec): string {
  return asset.type === "native" ? "XLM" : `${asset.code}:${asset.issuer}`;
}

export class MemoryReplayStore implements ReplayStore {
  private readonly records = new Map<string, ReplayRecord>();

  has(txHash: string): boolean {
    return this.records.has(txHash.toLowerCase());
  }

  get(txHash: string): ReplayRecord | undefined {
    return this.records.get(txHash.toLowerCase());
  }

  add(record: ReplayRecord): void {
    this.records.set(record.txHash.toLowerCase(), {
      ...record,
      txHash: record.txHash.toLowerCase(),
    });
  }

  size(): number {
    return this.records.size;
  }
}

export class FileReplayStore implements ReplayStore {
  private readonly records = new Map<string, ReplayRecord>();
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    if (!fs.existsSync(this.filePath)) return;
    const raw = fs.readFileSync(this.filePath, "utf-8").trim();
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, ReplayRecord>;
    for (const [k, v] of Object.entries(parsed)) {
      this.records.set(k.toLowerCase(), v);
    }
  }

  private flush(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const obj = Object.fromEntries(this.records.entries());
    fs.writeFileSync(this.filePath, JSON.stringify(obj, null, 2), "utf-8");
  }

  has(txHash: string): boolean {
    return this.records.has(txHash.toLowerCase());
  }

  get(txHash: string): ReplayRecord | undefined {
    return this.records.get(txHash.toLowerCase());
  }

  add(record: ReplayRecord): void {
    const normalized = record.txHash.toLowerCase();
    this.records.set(normalized, { ...record, txHash: normalized });
    this.flush();
  }

  size(): number {
    return this.records.size;
  }
}

export interface GatewayOptions {
  destination: string;
  horizonClient: HorizonVerifierClient;
  horizonUrl?: string;
  replayStore?: ReplayStore;
  defaultTtlSeconds?: number;
  nowFn?: () => number;
}

export class StellarX402Gateway {
  public readonly destination: string;
  public readonly horizonUrl: string;
  private readonly horizonClient: HorizonVerifierClient;
  private readonly replayStore: ReplayStore;
  private readonly defaultTtlSeconds: number;
  private readonly nowFn: () => number;

  private readonly challengesById = new Map<string, X402Challenge>();
  private readonly challengesByMemo = new Map<string, X402Challenge>();
  private readonly settledChallenges = new Set<string>();

  constructor(options: GatewayOptions) {
    if (!options.destination || !options.destination.startsWith("G")) {
      throw new Error("StellarX402Gateway requires a valid Stellar G... public destination address.");
    }
    this.destination = options.destination;
    this.horizonClient = options.horizonClient;
    this.horizonUrl = options.horizonUrl ?? DEFAULT_HORIZON_TESTNET_URL;
    this.replayStore = options.replayStore ?? new MemoryReplayStore();
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 300;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  issueChallenge(
    tool: string,
    amount: string,
    asset: StellarAssetSpec = NATIVE_XLM,
    ttlSeconds: number = this.defaultTtlSeconds,
  ): X402Challenge {
    parseStroops(amount);
    const nowMs = this.nowFn();
    const challengeId = `chg_${crypto.randomBytes(8).toString("hex")}`;
    // Stellar Memo.text max length is 28 ASCII bytes; "x402:" (5) + 16 hex chars = 21 bytes.
    const memo = `x402:${crypto.randomBytes(8).toString("hex")}`;
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();

    const challenge: X402Challenge = {
      x402Version: "2",
      scheme: "exact",
      network: "stellar:testnet",
      challengeId,
      tool,
      destination: this.destination,
      amount,
      asset,
      memo,
      issuedAt,
      expiresAt,
      maxTimeoutSeconds: ttlSeconds,
      horizonUrl: this.horizonUrl,
      instructions:
        `Submit a Stellar Testnet payment of at least ${amount} ${formatAssetDescriptor(asset)} ` +
        `to ${this.destination} with Memo.text("${memo}"), then retry with X-Payment-Proof (or MCP _meta.paymentProof).`,
    };

    this.challengesById.set(challengeId, challenge);
    this.challengesByMemo.set(memo, challenge);
    return challenge;
  }

  getChallenge(challengeId: string): X402Challenge | undefined {
    return this.challengesById.get(challengeId);
  }

  buildPaymentRequiredPayload(challenge: X402Challenge): PaymentRequiredPayload {
    return {
      allowed: false,
      http_status: 402,
      error: "Payment Required",
      message:
        `Tool '${challenge.tool}' requires ${challenge.amount} ${formatAssetDescriptor(challenge.asset)} ` +
        `on Stellar Testnet (memo=${challenge.memo}).`,
      x402Version: "2",
      challenge,
      accepts: [
        {
          scheme: "exact",
          network: "stellar:testnet",
          payTo: challenge.destination,
          amount: challenge.amount,
          asset: formatAssetDescriptor(challenge.asset),
          memo: challenge.memo,
          challengeId: challenge.challengeId,
          maxTimeoutSeconds: challenge.maxTimeoutSeconds,
          expiresAt: challenge.expiresAt,
        },
      ],
    };
  }

  async verifyPayment(proof: PaymentProof, expectedTool: string): Promise<VerificationResult> {
    const txHash = (proof.txHash || "").trim().toLowerCase();
    if (!TX_HASH_RE.test(txHash)) {
      return {
        ok: false,
        code: "INVALID_TX_HASH",
        reason: "Transaction hash must be a 64-character hex string.",
      };
    }

    if (this.replayStore.has(txHash)) {
      const prior = this.replayStore.get(txHash);
      return {
        ok: false,
        code: "REPLAY_DETECTED",
        reason: `Transaction ${txHash} was already consumed for challenge ${prior?.challengeId ?? "unknown"} (${prior?.tool ?? "unknown"}).`,
      };
    }

    let tx;
    try {
      tx = await this.horizonClient.getTransaction(txHash);
    } catch (err) {
      return {
        ok: false,
        code: "HORIZON_ERROR",
        reason: `Failed to query Stellar Horizon: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (!tx) {
      return {
        ok: false,
        code: "TX_NOT_FOUND",
        reason: `Transaction ${txHash} was not found on Stellar Horizon Testnet.`,
      };
    }

    if (!tx.successful) {
      return {
        ok: false,
        code: "TX_FAILED",
        reason: `Transaction ${txHash} did not succeed on-chain (successful=false).`,
      };
    }

    const txMemo = tx.memo_type === "text" && typeof tx.memo === "string" ? tx.memo : "";
    const challenge = proof.challengeId
      ? this.challengesById.get(proof.challengeId)
      : this.challengesByMemo.get(txMemo);

    if (!challenge) {
      return {
        ok: false,
        code: "CHALLENGE_NOT_FOUND",
        reason: proof.challengeId
          ? `Unknown challengeId '${proof.challengeId}'.`
          : `No active challenge matches transaction memo '${txMemo}'.`,
      };
    }

    if (challenge.tool !== expectedTool) {
      return {
        ok: false,
        code: "TOOL_MISMATCH",
        reason: `Challenge ${challenge.challengeId} was issued for '${challenge.tool}', not '${expectedTool}'.`,
        challenge,
      };
    }

    if (this.settledChallenges.has(challenge.challengeId)) {
      return {
        ok: false,
        code: "CHALLENGE_ALREADY_SETTLED",
        reason: `Challenge ${challenge.challengeId} has already been settled.`,
        challenge,
      };
    }

    const nowMs = this.nowFn();
    if (nowMs > Date.parse(challenge.expiresAt)) {
      return {
        ok: false,
        code: "CHALLENGE_EXPIRED",
        reason: `Challenge ${challenge.challengeId} expired at ${challenge.expiresAt}.`,
        challenge,
      };
    }

    if (txMemo !== challenge.memo) {
      return {
        ok: false,
        code: "MEMO_MISMATCH",
        reason: `Expected Memo.text '${challenge.memo}', but transaction carried '${txMemo || "<none>"}'.`,
        challenge,
      };
    }

    let ops: HorizonOperationRecord[];
    try {
      ops = await this.horizonClient.getTransactionOperations(txHash);
    } catch (err) {
      return {
        ok: false,
        code: "HORIZON_ERROR",
        reason: `Failed to fetch operations for ${txHash}: ${err instanceof Error ? err.message : String(err)}`,
        challenge,
      };
    }

    const requiredStroops = parseStroops(challenge.amount);
    const matchedOp = ops.find((op) => this.matchesPaymentOperation(op, challenge, requiredStroops));

    if (!matchedOp) {
      return {
        ok: false,
        code: "PAYMENT_OPERATION_NOT_FOUND",
        reason:
          `No matching payment operation found in ${txHash} paying >= ${challenge.amount} ` +
          `${formatAssetDescriptor(challenge.asset)} to ${challenge.destination}.`,
        challenge,
      };
    }

    const amountPaid = matchedOp.type === "create_account"
      ? (matchedOp.starting_balance ?? challenge.amount)
      : (matchedOp.amount ?? challenge.amount);
    const payer = matchedOp.from ?? matchedOp.funder ?? tx.source_account;
    const verifiedAt = new Date(this.nowFn()).toISOString();

    this.replayStore.add({
      txHash,
      challengeId: challenge.challengeId,
      tool: challenge.tool,
      payer,
      amountPaid,
      settledAt: verifiedAt,
    });
    this.settledChallenges.add(challenge.challengeId);

    return {
      ok: true,
      challenge,
      txHash,
      payer,
      destination: challenge.destination,
      amountPaid,
      assetCode: challenge.asset.code,
      ledger: tx.ledger,
      explorerUrl: `${STELLAR_EXPERT_TESTNET_TX_BASE}${txHash}`,
      verifiedAt,
    };
  }

  getStats(): { settledCount: number; activeChallenges: number } {
    return {
      settledCount: this.replayStore.size(),
      activeChallenges: this.challengesById.size - this.settledChallenges.size,
    };
  }

  private matchesPaymentOperation(
    op: HorizonOperationRecord,
    challenge: X402Challenge,
    requiredStroops: bigint,
  ): boolean {
    if (op.transaction_successful === false) return false;

    if (op.type === "payment") {
      if (op.to !== challenge.destination) return false;
      if (!this.matchesAsset(op, challenge.asset)) return false;
      if (!op.amount) return false;
      try {
        return parseStroops(op.amount) >= requiredStroops;
      } catch {
        return false;
      }
    }

    if (op.type === "create_account" && challenge.asset.type === "native") {
      if (op.account !== challenge.destination) return false;
      if (!op.starting_balance) return false;
      try {
        return parseStroops(op.starting_balance) >= requiredStroops;
      } catch {
        return false;
      }
    }

    return false;
  }

  private matchesAsset(op: HorizonOperationRecord, asset: StellarAssetSpec): boolean {
    if (asset.type === "native") {
      return op.asset_type === "native";
    }
    return (
      op.asset_type === asset.type &&
      op.asset_code === asset.code &&
      op.asset_issuer === asset.issuer
    );
  }
}
