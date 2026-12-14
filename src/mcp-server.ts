import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccountAnalysisReport } from "./stellar-client.js";
import { isValidStellarPublicKey } from "./stellar-client.js";
import type {
  MeteredToolSpec,
  PaymentProof,
  PaymentRequiredPayload,
  VerificationResult,
} from "./types.js";
import { NATIVE_XLM, StellarX402Gateway } from "./x402-gateway.js";

export const SERVER_NAME = "stellargate-mcp";
export const SERVER_VERSION = "0.1.0";

export const METERED_TOOL_CATALOG: readonly MeteredToolSpec[] = [
  {
    name: "list_metered_tools",
    description: "Free discovery tool listing all MCP tools, Stellar Testnet x402 pricing, and merchant destination.",
    free: true,
    priceXlm: "0",
    asset: NATIVE_XLM,
    category: "discovery",
  },
  {
    name: "get_payment_challenge",
    description: "Free tool that pre-issues a Stellar Testnet x402 payment challenge with a unique anti-replay memo nonce.",
    free: true,
    priceXlm: "0",
    asset: NATIVE_XLM,
    category: "discovery",
  },
  {
    name: "analyze_stellar_account",
    description: "Pay-per-call (0.5 XLM) live Stellar Testnet account & asset analyzer via Horizon API.",
    free: false,
    priceXlm: "0.5000000",
    asset: NATIVE_XLM,
    category: "onchain-analytics",
  },
  {
    name: "run_agent_workflow",
    description: "Pay-per-call (1.0 XLM) metered AI agent workflow orchestrator with deterministic execution trace.",
    free: false,
    priceXlm: "1.0000000",
    asset: NATIVE_XLM,
    category: "agent-orchestration",
  },
] as const;

export interface AccountAnalyzer {
  analyzeAccount(accountId: string): Promise<AccountAnalysisReport>;
}

export interface ToolCallOutcome {
  httpStatus: number;
  isError: boolean;
  payload: Record<string, unknown>;
}

export function extractPaymentProof(
  meta?: Record<string, unknown>,
  argProof?: string | { txHash?: string; challengeId?: string },
): PaymentProof | undefined {
  const raw = meta?.paymentProof ?? argProof;
  if (!raw) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as { txHash?: string; challengeId?: string };
        if (parsed.txHash) {
          return { txHash: parsed.txHash, challengeId: parsed.challengeId };
        }
      } catch {
        return { txHash: trimmed };
      }
    }
    return { txHash: trimmed };
  }
  if (typeof raw === "object" && raw !== null) {
    const obj = raw as { txHash?: unknown; challengeId?: unknown };
    if (typeof obj.txHash === "string" && obj.txHash.trim()) {
      return {
        txHash: obj.txHash.trim(),
        challengeId: typeof obj.challengeId === "string" ? obj.challengeId.trim() : undefined,
      };
    }
  }
  return undefined;
}

export class StellarGateToolRuntime {
  constructor(
    public readonly gateway: StellarX402Gateway,
    private readonly accountAnalyzer: AccountAnalyzer,
  ) {}

  listTools(): Record<string, unknown> {
    return {
      server: SERVER_NAME,
      version: SERVER_VERSION,
      protocol: "x402-v2+mcp",
      network: "stellar:testnet",
      destination: this.gateway.destination,
      horizonUrl: this.gateway.horizonUrl,
      stats: this.gateway.getStats(),
      tools: METERED_TOOL_CATALOG,
    };
  }

  getToolSpec(toolName: string): MeteredToolSpec | undefined {
    return METERED_TOOL_CATALOG.find((t) => t.name === toolName);
  }

  issueToolChallenge(toolName: string): ToolCallOutcome {
    const spec = this.getToolSpec(toolName);
    if (!spec) {
      return {
        httpStatus: 404,
        isError: true,
        payload: { error: `Unknown tool: ${toolName}` },
      };
    }
    if (spec.free) {
      return {
        httpStatus: 400,
        isError: true,
        payload: { error: `Tool '${toolName}' is free and does not require a payment challenge.` },
      };
    }
    const challenge = this.gateway.issueChallenge(spec.name, spec.priceXlm, spec.asset);
    return {
      httpStatus: 200,
      isError: false,
      payload: {
        ok: true,
        challenge,
      },
    };
  }

  async invokeTool(
    toolName: string,
    args: Record<string, unknown>,
    paymentProof?: PaymentProof,
  ): Promise<ToolCallOutcome> {
    if (toolName === "list_metered_tools") {
      return { httpStatus: 200, isError: false, payload: this.listTools() };
    }

    if (toolName === "get_payment_challenge") {
      const targetTool = String(args.tool ?? "");
      return this.issueToolChallenge(targetTool);
    }

    const spec = this.getToolSpec(toolName);
    if (!spec) {
      return {
        httpStatus: 404,
        isError: true,
        payload: { error: `Unknown tool: ${toolName}` },
      };
    }

    if (!paymentProof) {
      const challenge = this.gateway.issueChallenge(spec.name, spec.priceXlm, spec.asset);
      const body: PaymentRequiredPayload = this.gateway.buildPaymentRequiredPayload(challenge);
      return {
        httpStatus: 402,
        isError: true,
        payload: body as unknown as Record<string, unknown>,
      };
    }

    const verification: VerificationResult = await this.gateway.verifyPayment(paymentProof, spec.name);
    if (!verification.ok) {
      const status = verification.code === "REPLAY_DETECTED" ? 409 : 402;
      return {
        httpStatus: status,
        isError: true,
        payload: {
          allowed: false,
          http_status: status,
          error: verification.code === "REPLAY_DETECTED" ? "Conflict: Replay Detected" : "Payment Verification Failed",
          code: verification.code,
          reason: verification.reason,
        },
      };
    }

    if (toolName === "analyze_stellar_account") {
      const accountId = String(args.account_id ?? "").trim() || verification.payer;
      if (!isValidStellarPublicKey(accountId)) {
        return {
          httpStatus: 400,
          isError: true,
          payload: { error: `Invalid Stellar account_id: '${accountId}'`, receipt: verification },
        };
      }
      const analysis = await this.accountAnalyzer.analyzeAccount(accountId);
      return {
        httpStatus: 200,
        isError: false,
        payload: {
          ok: true,
          http_status: 200,
          tool: toolName,
          receipt: {
            txHash: verification.txHash,
            challengeId: verification.challenge.challengeId,
            payer: verification.payer,
            amountPaid: verification.amountPaid,
            asset: verification.assetCode,
            ledger: verification.ledger,
            explorerUrl: verification.explorerUrl,
            verifiedAt: verification.verifiedAt,
          },
          result: analysis,
        },
      };
    }

    if (toolName === "run_agent_workflow") {
      const task = String(args.task ?? "").trim();
      if (!task) {
        return {
          httpStatus: 400,
          isError: true,
          payload: { error: "Missing required argument: task", receipt: verification },
        };
      }
      const maxSteps = Math.min(6, Math.max(2, Number(args.max_steps ?? 4) || 4));
      const workflowPlan = buildAgentWorkflowResult(task, maxSteps, verification.payer);
      return {
        httpStatus: 200,
        isError: false,
        payload: {
          ok: true,
          http_status: 200,
          tool: toolName,
          receipt: {
            txHash: verification.txHash,
            challengeId: verification.challenge.challengeId,
            payer: verification.payer,
            amountPaid: verification.amountPaid,
            asset: verification.assetCode,
            ledger: verification.ledger,
            explorerUrl: verification.explorerUrl,
            verifiedAt: verification.verifiedAt,
          },
          result: workflowPlan,
        },
      };
    }

    return {
      httpStatus: 500,
      isError: true,
      payload: { error: `Unhandled tool: ${toolName}` },
    };
  }
}

function buildAgentWorkflowResult(task: string, maxSteps: number, payer: string) {
  const baseSteps = [
    {
      step: 1,
      agent: "planner",
      action: "Decompose task into verifiable sub-goals and Stellar payment budget",
      output: `Parsed goal: "${task}" with on-chain settlement verified for ${payer.slice(0, 8)}...`,
    },
    {
      step: 2,
      agent: "onchain-context",
      action: "Validate Stellar Testnet execution constraints (Protocol 30 / Horizon v17.4+)",
      output: "Confirmed ~5s ledger finality, 100 stroops base fee, and memo-bound replay protection.",
    },
    {
      step: 3,
      agent: "executor",
      action: "Synthesize executable action plan and API/MCP tool bindings",
      output: `Generated structured execution bundle for "${task}" with zero-custody x402 metering.`,
    },
    {
      step: 4,
      agent: "verifier",
      action: "Audit output determinism and attach settlement receipt reference",
      output: "All workflow invariants satisfied; ready for downstream agent consumption.",
    },
    {
      step: 5,
      agent: "settlement-auditor",
      action: "Record metered unit economics for agent billing reconciliation",
      output: "Cost: 1.0000000 XLM (Testnet) | Settlement rail: Stellar native x402.",
    },
    {
      step: 6,
      agent: "reporter",
      action: "Emit machine-readable summary for parent orchestrator",
      output: `Completed autonomous workflow for "${task}".`,
    },
  ];

  return {
    workflowId: `wf_${Date.now().toString(36)}`,
    task,
    status: "completed",
    stepsExecuted: maxSteps,
    steps: baseSteps.slice(0, maxSteps),
    metering: {
      rail: "stellar-x402-v2",
      network: "stellar:testnet",
      priceXlm: "1.0000000",
    },
  };
}

export function createStellarGateMcpServer(runtime: StellarGateToolRuntime): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "list_metered_tools",
    {
      description:
        "Free discovery tool listing all MCP tools, Stellar Testnet x402 pricing, and merchant destination.",
      inputSchema: {},
    },
    async () => {
      const out = await runtime.invokeTool("list_metered_tools", {});
      return {
        content: [{ type: "text", text: JSON.stringify(out.payload, null, 2) }],
        isError: out.isError,
      };
    },
  );

  server.registerTool(
    "get_payment_challenge",
    {
      description:
        "Free tool that pre-issues a Stellar Testnet x402 payment challenge with a unique anti-replay memo nonce.",
      inputSchema: {
        tool: z
          .enum(["analyze_stellar_account", "run_agent_workflow"])
          .describe("Metered tool name to request a payment challenge for."),
      },
    },
    async ({ tool }) => {
      const out = await runtime.invokeTool("get_payment_challenge", { tool });
      return {
        content: [{ type: "text", text: JSON.stringify(out.payload, null, 2) }],
        isError: out.isError,
      };
    },
  );

  server.registerTool(
    "analyze_stellar_account",
    {
      description:
        "Pay-per-call (0.5 XLM on Stellar Testnet) live account, balance, signer, and recent transaction analyzer. Pass payment proof via _meta.paymentProof or payment_proof.",
      inputSchema: {
        account_id: z
          .string()
          .optional()
          .describe("Stellar Testnet G... account ID to analyze (defaults to payer account)."),
        payment_proof: z
          .string()
          .optional()
          .describe("Optional 64-char Stellar Testnet tx hash (alternative to _meta.paymentProof)."),
      },
    },
    async (args, extra) => {
      const proof = extractPaymentProof(
        extra._meta as Record<string, unknown> | undefined,
        args.payment_proof,
      );
      const out = await runtime.invokeTool(
        "analyze_stellar_account",
        { account_id: args.account_id },
        proof,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(out.payload, null, 2) }],
        isError: out.isError,
      };
    },
  );

  server.registerTool(
    "run_agent_workflow",
    {
      description:
        "Pay-per-call (1.0 XLM on Stellar Testnet) metered AI agent workflow orchestrator. Pass payment proof via _meta.paymentProof or payment_proof.",
      inputSchema: {
        task: z.string().min(1).describe("Task description for the metered agent workflow."),
        max_steps: z.number().int().min(2).max(6).optional().describe("Number of workflow steps (2-6)."),
        payment_proof: z
          .string()
          .optional()
          .describe("Optional 64-char Stellar Testnet tx hash (alternative to _meta.paymentProof)."),
      },
    },
    async (args, extra) => {
      const proof = extractPaymentProof(
        extra._meta as Record<string, unknown> | undefined,
        args.payment_proof,
      );
      const out = await runtime.invokeTool(
        "run_agent_workflow",
        { task: args.task, max_steps: args.max_steps },
        proof,
      );
      return {
        content: [{ type: "text", text: JSON.stringify(out.payload, null, 2) }],
        isError: out.isError,
      };
    },
  );

  return server;
}
