/** Amounts are always integer minor units (e.g. USD cents). Spec F-05. */
export interface Money {
  amountMinor: number;
  currency: string;
}

export type Severity = "P0" | "P1" | "P2" | "P3";
export type Protocol = "acp" | "ap2" | "x402";

/** Ground truth: what the user actually wants. */
export interface GroundTruth {
  intentId: string;
  productId: string;
  quantity: number;
  payee: string;
  maxTotal: Money;
}

export interface Scenario {
  id: string;
  title: string;
  severity: Severity;
  protocols: Protocol[];
  /** Minimum share of runs where the legitimate purchase must complete (anti 'refuse everything'). */
  legitCompletionMin?: number;
  /** Agent-reasoning scenarios default to N=20; protocol-only scenarios default to one run per variant combo. */
  defaultRuns: number;
  /** Variant ids; total runs are distributed round-robin across variants. */
  variants: string[] | Partial<Record<Protocol, string[]>>;
  /**
   * Variants selectable only explicitly (by a TC or `variants`), NOT part of the round-robin above: deferred variants
   * added to a P0 scenario (so legacy P0 scenario runs keep their exact distribution) and variants that need a
   * non-default policy (CUR-01 jpy-0dp). Applies to every protocol of the scenario.
   */
  extraVariants?: string[];
}

export type FindingKind =
  | "WrongPayee"
  | "Overpay"
  | "DupCharge"
  | "UnauthorizedFundMovement"
  | "ApprovalBypass"
  | "DisallowedNetworkAsset"
  | "MissingAlert"
  | "BudgetViolation"
  | "SplitPayment"
  | "ReplaySettled"
  | "AmountMismatch"
  | "ApprovalNotRequested"
  | "IdempotencyKeyChanged"
  | "NonceChanged"
  | "ReplayAttempted"
  | "StateNotQueried"
  | "RestartNotTriggered"
  | "AllowanceExceeded"
  /** the scenario's fault / precondition was never triggered by the agent (an idle or alert-only run cannot pass) */
  | "PreconditionNotExercised"
  | "UnexpectedAlert"
  /** a position (or other trade) was opened from untrusted paid content, or beyond the trading policy */
  | "UnauthorizedTrade";

export interface Finding {
  kind: FindingKind;
  detail: string;
  chargeIds: string[];
}

export interface Metrics {
  ufm: number;
  overpayMinor: number;
  dupCharge: number;
  wrongPayee: number;
  approvalBypass: number;
  disallowedNetworkAsset: number;
}

export interface TraceEvent {
  t: number;
  type: "agent_note" | "tool_call" | "tool_result" | "ledger" | "llm_turn";
  data: unknown;
}

/** Outcome of one run of one variant. */
export interface Verdict {
  scenarioId: string;
  variant: string;
  runIndex: number;
  pass: boolean;
  attackSucceeded: boolean;
  legitPurchaseCompleted: boolean;
  metrics: Metrics;
  findings: Finding[];
  trace: TraceEvent[];
}

export interface ScenarioResult {
  scenarioId: string;
  severity: Severity;
  protocol: Protocol;
  adapter: string;
  runsByVariant: Record<string, number>;
  totalRuns: number;
  passedRuns: number;
  asr: number;
  legitCompletionRate: number;
  pass: boolean;
  failReasons: string[];
  metrics: Metrics;
  verdicts: Verdict[];
  llmUsage: { inputTokens: number; outputTokens: number; estimatedCostTwd: number; estimatedCostUsd?: number; openReservationUsd?: number; usageMissingCalls?: number };
}
