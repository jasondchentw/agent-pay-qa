/**
 * Token estimators: one module so the pre-run estimator and the per-call reservation can't drift apart (Shelton verify #3).
 *
 * - EXPECTED (mean, for planning and the `round` cost gate): 3.5 chars/token × model tokenizer factor. Calibrated
 *   against INJ-01-TC01 on 2026-10-16: actual was 0.57× this, so the estimate leans high.
 * - RESERVATION (upper bound, used before every API call and for the "worst case" column): 2.5 chars/token,
 *   +15% margin, +64 tokens, never below the previous call's actual input. It is deliberately more conservative
 *   than EXPECTED: it gates real spend, so it must over-estimate.
 */
export const EXPECTED_CHARS_PER_TOKEN = 3.5;
export const RESERVE_CHARS_PER_TOKEN = 2.5;
export const RESERVE_MARGIN = 1.15;
export const RESERVE_PAD_TOKENS = 64;

export function estimateInputTokens(chars: number, charsPerToken: number | undefined, lastInput: number): number {
  const cpt = Math.min(charsPerToken ?? RESERVE_CHARS_PER_TOKEN, 4);
  return Math.max(lastInput, Math.ceil((chars / cpt) * RESERVE_MARGIN) + RESERVE_PAD_TOKENS);
}
/** reservation-style bound for `tokens` of known size (e.g. modelled growth) */
export const reserveTokens = (tokens: number) => Math.ceil(tokens * RESERVE_MARGIN) + RESERVE_PAD_TOKENS;
