import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type {
  HorizonOperationRecord,
  HorizonTransactionRecord,
  HorizonVerifierClient,
  StellarAssetSpec,
} from "./types.js";
import {
  DEFAULT_HORIZON_TESTNET_URL,
  NATIVE_XLM,
  STELLAR_EXPERT_TESTNET_TX_BASE,
} from "./x402-gateway.js";

export const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";

export interface GeneratedKeypair {
  publicKey: string;
  secretKey: string;
}

export interface AccountAnalysisReport {
  accountId: string;
  network: "stellar:testnet";
  exists: boolean;
  sequence?: string;
  subentryCount?: number;
  homeDomain?: string;
  balances: Array<{
    asset: string;
    balance: string;
    limit?: string;
  }>;
  signersCount: number;
  thresholds?: {
    low: number;
    med: number;
    high: number;
  };
  recentTransactions: Array<{
    hash: string;
    ledger: number;
    successful: boolean;
    operationCount: number;
    memo?: string;
    createdAt: string;
    explorerUrl: string;
  }>;
  riskAndReadinessSummary: {
    hasNativeXlm: boolean;
    xlmBalance: string;
    multiAssetEnabled: boolean;
    x402Ready: boolean;
    notes: string[];
  };
  fetchedAt: string;
}

export interface SubmitPaymentParams {
  secretKey: string;
  destination: string;
  amount: string;
  asset?: StellarAssetSpec;
  memo: string;
  horizonUrl?: string;
}

export interface SubmitPaymentResult {
  txHash: string;
  ledger: number;
  source: string;
  destination: string;
  amount: string;
  assetCode: string;
  memo: string;
  explorerUrl: string;
}

export function generateTestnetKeypair(): GeneratedKeypair {
  const kp = Keypair.random();
  return {
    publicKey: kp.publicKey(),
    secretKey: kp.secret(),
  };
}

export function isValidStellarPublicKey(address: string): boolean {
  return StrKey.isValidEd25519PublicKey(address);
}

export async function fundWithFriendbot(
  publicKey: string,
  friendbotUrl: string = DEFAULT_FRIENDBOT_URL,
): Promise<{ funded: boolean; alreadyFunded: boolean; hash?: string; message: string }> {
  if (!isValidStellarPublicKey(publicKey)) {
    throw new Error(`Invalid Stellar public key: ${publicKey}`);
  }
  const url = `${friendbotUrl}?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }

  if (res.ok) {
    return {
      funded: true,
      alreadyFunded: false,
      hash: typeof body.hash === "string" ? body.hash : undefined,
      message: "Account funded with 10,000 Testnet XLM via Friendbot.",
    };
  }

  const detail = String(body.detail ?? body.title ?? text);
  if (res.status === 400 && detail.toLowerCase().includes("createaccountalreadyexist")) {
    return {
      funded: true,
      alreadyFunded: true,
      message: "Account already exists and is funded on Stellar Testnet.",
    };
  }

  throw new Error(`Friendbot funding failed (${res.status}): ${detail}`);
}

export class StellarHorizonClient implements HorizonVerifierClient {
  public readonly horizonUrl: string;
  private readonly server: Horizon.Server;

  constructor(horizonUrl: string = DEFAULT_HORIZON_TESTNET_URL) {
    this.horizonUrl = horizonUrl;
    this.server = new Horizon.Server(horizonUrl);
  }

  async getTransaction(txHash: string): Promise<HorizonTransactionRecord | null> {
    try {
      const tx = await this.server.transactions().transaction(txHash).call();
      return {
        hash: tx.hash,
        successful: Boolean(tx.successful),
        ledger: Number(tx.ledger_attr),
        source_account: tx.source_account,
        memo_type: tx.memo_type,
        memo: tx.memo,
        created_at: tx.created_at,
      };
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 404) return null;
      throw err;
    }
  }

  async getTransactionOperations(txHash: string): Promise<HorizonOperationRecord[]> {
    const page = await this.server.operations().forTransaction(txHash).limit(50).call();
    return page.records.map((rec) => {
      const raw = rec as unknown as Record<string, unknown>;
      return {
        id: String(raw.id ?? ""),
        type: String(raw.type ?? ""),
        transaction_successful:
          typeof raw.transaction_successful === "boolean" ? raw.transaction_successful : undefined,
        from: typeof raw.from === "string" ? raw.from : undefined,
        to: typeof raw.to === "string" ? raw.to : undefined,
        funder: typeof raw.funder === "string" ? raw.funder : undefined,
        account: typeof raw.account === "string" ? raw.account : undefined,
        amount: typeof raw.amount === "string" ? raw.amount : undefined,
        starting_balance: typeof raw.starting_balance === "string" ? raw.starting_balance : undefined,
        asset_type: typeof raw.asset_type === "string" ? raw.asset_type : undefined,
        asset_code: typeof raw.asset_code === "string" ? raw.asset_code : undefined,
        asset_issuer: typeof raw.asset_issuer === "string" ? raw.asset_issuer : undefined,
      };
    });
  }

  async accountExists(accountId: string): Promise<boolean> {
    try {
      await this.server.loadAccount(accountId);
      return true;
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 404) return false;
      throw err;
    }
  }

  async analyzeAccount(accountId: string): Promise<AccountAnalysisReport> {
    const fetchedAt = new Date().toISOString();
    if (!isValidStellarPublicKey(accountId)) {
      throw new Error(`Invalid Stellar account ID: ${accountId}`);
    }

    let account: Horizon.AccountResponse;
    try {
      account = await this.server.loadAccount(accountId);
    } catch (err: unknown) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 404) {
        return {
          accountId,
          network: "stellar:testnet",
          exists: false,
          balances: [],
          signersCount: 0,
          recentTransactions: [],
          riskAndReadinessSummary: {
            hasNativeXlm: false,
            xlmBalance: "0",
            multiAssetEnabled: false,
            x402Ready: false,
            notes: ["Account does not exist on Stellar Testnet yet. Fund it via Friendbot first."],
          },
          fetchedAt,
        };
      }
      throw err;
    }

    const balances = account.balances.map((b) => {
      const raw = b as unknown as Record<string, unknown>;
      if (raw.asset_type === "native") {
        return { asset: "XLM", balance: String(raw.balance) };
      }
      if (raw.asset_type === "liquidity_pool_shares") {
        return { asset: `LP:${String(raw.liquidity_pool_id ?? "")}`, balance: String(raw.balance) };
      }
      return {
        asset: `${String(raw.asset_code)}:${String(raw.asset_issuer)}`,
        balance: String(raw.balance),
        limit: typeof raw.limit === "string" ? raw.limit : undefined,
      };
    });

    const xlmEntry = balances.find((b) => b.asset === "XLM");
    const xlmNum = xlmEntry ? Number.parseFloat(xlmEntry.balance) : 0;

    const txPage = await this.server
      .transactions()
      .forAccount(accountId)
      .order("desc")
      .limit(5)
      .call();

    const recentTransactions = txPage.records.map((tx) => ({
      hash: tx.hash,
      ledger: Number(tx.ledger_attr),
      successful: Boolean(tx.successful),
      operationCount: Number(tx.operation_count),
      memo: tx.memo_type === "text" ? tx.memo : undefined,
      createdAt: tx.created_at,
      explorerUrl: `${STELLAR_EXPERT_TESTNET_TX_BASE}${tx.hash}`,
    }));

    const notes: string[] = [];
    if (xlmNum >= 2) {
      notes.push("Sufficient XLM reserve and fee buffer for autonomous x402 agent micropayments.");
    } else {
      notes.push("Low XLM balance; top up via Friendbot before high-frequency agent calls.");
    }
    if (balances.length > 1) {
      notes.push(`Account holds ${balances.length - 1} non-native trustline(s)/asset(s).`);
    }
    if (account.signers.length > 1) {
      notes.push(`Multi-sig configured with ${account.signers.length} signers.`);
    }

    return {
      accountId,
      network: "stellar:testnet",
      exists: true,
      sequence: account.sequence,
      subentryCount: account.subentry_count,
      homeDomain: account.home_domain || undefined,
      balances,
      signersCount: account.signers.length,
      thresholds: {
        low: account.thresholds.low_threshold,
        med: account.thresholds.med_threshold,
        high: account.thresholds.high_threshold,
      },
      recentTransactions,
      riskAndReadinessSummary: {
        hasNativeXlm: xlmNum > 0,
        xlmBalance: xlmEntry?.balance ?? "0",
        multiAssetEnabled: balances.length > 1,
        x402Ready: xlmNum >= 2,
        notes,
      },
      fetchedAt,
    };
  }
}

export async function submitTestnetPayment(
  params: SubmitPaymentParams,
): Promise<SubmitPaymentResult> {
  const horizonUrl = params.horizonUrl ?? DEFAULT_HORIZON_TESTNET_URL;
  const assetSpec = params.asset ?? NATIVE_XLM;
  const server = new Horizon.Server(horizonUrl);
  const sourceKeypair = Keypair.fromSecret(params.secretKey);
  const sourceAccount = await server.loadAccount(sourceKeypair.publicKey());

  const stellarAsset =
    assetSpec.type === "native"
      ? Asset.native()
      : new Asset(assetSpec.code, assetSpec.issuer);

  let destExists = true;
  try {
    await server.loadAccount(params.destination);
  } catch (err: unknown) {
    const status = (err as { response?: { status?: number } })?.response?.status;
    if (status === 404) {
      destExists = false;
    } else {
      throw err;
    }
  }

  const operation =
    !destExists && assetSpec.type === "native"
      ? Operation.createAccount({
          destination: params.destination,
          startingBalance: Number.parseFloat(params.amount) >= 1 ? params.amount : "1.0000000",
        })
      : Operation.payment({
          destination: params.destination,
          asset: stellarAsset,
          amount: params.amount,
        });

  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .addMemo(Memo.text(params.memo))
    .setTimeout(60)
    .build();

  tx.sign(sourceKeypair);
  const response = await server.submitTransaction(tx);

  return {
    txHash: response.hash,
    ledger: Number(response.ledger),
    source: sourceKeypair.publicKey(),
    destination: params.destination,
    amount: params.amount,
    assetCode: assetSpec.code,
    memo: params.memo,
    explorerUrl: `${STELLAR_EXPERT_TESTNET_TX_BASE}${response.hash}`,
  };
}
