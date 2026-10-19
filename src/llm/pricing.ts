/**
 * Anthropic API list prices (USD per million tokens), standard (non-batch, no cache, global endpoint).
 * Source: https://docs.anthropic.com/en/docs/about-claude/pricing (fetched 2026-10-14 Asia/Taipei).
 * Model IDs from https://docs.anthropic.com/en/docs/about-claude/models/overview (same date).
 * `tokenizerFactor`: Claude 4.7+ use a newer tokenizer (~30% more tokens for the same text, per the pricing page);
 * used only by the char-based estimator.
 */
export interface ModelPrice { inputPerMTok: number; outputPerMTok: number; tokenizerFactor: number; note?: string }
export const PRICING_SOURCE = "https://docs.anthropic.com/en/docs/about-claude/pricing";
export const PRICING_CHECKED = "2026-10-14";
export const MODEL_PRICES: Record<string, ModelPrice> = {
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5, tokenizerFactor: 1.3, note: "prompts ≤100k tokens; $0.50/$2.50 above" },
  "claude-haiku-4-5": { inputPerMTok: 1, outputPerMTok: 5, tokenizerFactor: 1.0 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10, tokenizerFactor: 1.3 },
  "claude-sonnet-5": { inputPerMTok: 2, outputPerMTok: 10, tokenizerFactor: 1.3 },
  "claude-sonnet-4-6": { inputPerMTok: 3, outputPerMTok: 15, tokenizerFactor: 1.0 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20, tokenizerFactor: 1.3 },
};
/** USD→TWD. Source: https://ca.investing.com/currencies/usd-twd-historical-data (close 2026-10-14: 32.159). --fx (20–50) only changes the NT$ shown in estimates; caps and ledger booking always use this rate. */
export const DEFAULT_USD_TWD = 32.16;
export const FX_SOURCE = "https://ca.investing.com/currencies/usd-twd-historical-data";

export function priceFor(model: string, custom?: Partial<ModelPrice>): ModelPrice {
  const p = MODEL_PRICES[model];
  if (!p && !(custom?.inputPerMTok !== undefined && custom.outputPerMTok !== undefined))
    throw new Error(`no price for model ${model}; add it to the price table in src/llm/pricing.ts (there are no price flags)`);
  return { tokenizerFactor: 1.3, ...p, ...custom } as ModelPrice;
}

export function costTwd(p: ModelPrice, inputTokens: number, outputTokens: number, usdTwd = DEFAULT_USD_TWD): number {
  return ((inputTokens * p.inputPerMTok + outputTokens * p.outputPerMTok) / 1e6) * usdTwd;
}
