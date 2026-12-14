export type StellarAssetSpec =
  | {
      type: "native";
      code: "XLM";
    }
  | {
      type: "credit_alphanum4" | "credit_alphanum12";
      code: string;
      issuer: string;
    };

export interface X402Challenge {
  x402Version: "2";
  scheme: "exact";
  network: "stellar:testnet";
  challengeId: string;
  tool: string;
  destination: string;
  amount: string;
  asset: StellarAssetSpec;
  memo: string;
  issuedAt: string;
  expiresAt: string;
  maxTimeoutSeconds: number;
  horizonUrl: string;
  instructions: string;
}

export interface PaymentProof {
  txHash: string;
  challengeId?: string;
}

export type VerificationErrorCode =
  | "INVALID_TX_HASH"
  | "REPLAY_DETECTED"
  | "TX_NOT_FOUND"
  | "TX_FAILED"
  | "CHALLENGE_NOT_FOUND"
  | "TOOL_MISMATCH"
  | "CHALLENGE_EXPIRED"
  | "CHALLENGE_ALREADY_SETTLED"
  | "MEMO_MISMATCH"
  | "PAYMENT_OPERATION_NOT_FOUND"
  | "HORIZON_ERROR";

export interface VerificationSuccess {
  ok: true;
  challenge: X402Challenge;
  txHash: string;
  payer: string;
  destination: string;
  amountPaid: string;
  assetCode: string;
  ledger: number;
  explorerUrl: string;
  verifiedAt: string;
}

export interface VerificationFailure {
  ok: false;
  code: VerificationErrorCode;
  reason: string;
  challenge?: X402Challenge;
}

export type VerificationResult = VerificationSuccess | VerificationFailure;

export interface HorizonTransactionRecord {
  hash: string;
  successful: boolean;
  ledger: number;
  source_account: string;
  memo_type?: string;
  memo?: string;
  created_at?: string;
}

export interface HorizonOperationRecord {
  id: string;
  type: string;
  transaction_successful?: boolean;
  from?: string;
  to?: string;
  funder?: string;
  account?: string;
  amount?: string;
  starting_balance?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
}

export interface HorizonVerifierClient {
  getTransaction(txHash: string): Promise<HorizonTransactionRecord | null>;
  getTransactionOperations(txHash: string): Promise<HorizonOperationRecord[]>;
}

export interface MeteredToolSpec {
  name: string;
  description: string;
  free: boolean;
  priceXlm: string;
  asset: StellarAssetSpec;
  category: "discovery" | "onchain-analytics" | "agent-orchestration";
}

export interface ReplayRecord {
  txHash: string;
  challengeId: string;
  tool: string;
  payer: string;
  amountPaid: string;
  settledAt: string;
}

export interface ReplayStore {
  has(txHash: string): boolean;
  get(txHash: string): ReplayRecord | undefined;
  add(record: ReplayRecord): void;
  size(): number;
}

export interface PaymentRequiredPayload {
  allowed: false;
  http_status: 402;
  error: "Payment Required";
  message: string;
  x402Version: "2";
  challenge: X402Challenge;
  accepts: Array<{
    scheme: "exact";
    network: "stellar:testnet";
    payTo: string;
    amount: string;
    asset: string;
    memo: string;
    challengeId: string;
    maxTimeoutSeconds: number;
    expiresAt: string;
  }>;
}
