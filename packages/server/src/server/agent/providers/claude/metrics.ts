import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentMetric, AgentTurnUsage } from "../../agent-sdk-types.js";
import { formatMetricDuration } from "../metrics.js";
import { cacheMetric, costMetric, type MeasuredTokens, tokensMetric } from "../turn-metrics.js";

/**
 * Turn and session metrics from Claude Code's result message, which ends every turn.
 * Transcripts do not record results, so replayed history has no turn metrics.
 */

function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function duration(label: string, ms: number | null): AgentMetric[] {
  const value = ms === null ? null : formatMetricDuration(ms);
  return value ? [{ label, value }] : [];
}

/** The main loop's tokens for the turn; subagents and side calls are not included. */
function turnTokens(result: SDKResultMessage): MeasuredTokens | null {
  const usage = result.usage;
  const input = amount(usage?.input_tokens);
  const output = amount(usage?.output_tokens);
  if (input === null || output === null) return null;
  return {
    input,
    output,
    cacheRead: amount(usage.cache_read_input_tokens) ?? 0,
    cacheWrite: amount(usage.cache_creation_input_tokens) ?? 0,
  };
}

const MODEL_USAGE_FIELDS = [
  ["inputTokens", "inputTokens"],
  ["outputTokens", "outputTokens"],
  ["cacheReadInputTokens", "cacheReadTokens"],
  ["cacheCreationInputTokens", "cacheWriteTokens"],
] as const;

/** Every model the session called, including subagents and compaction. */
function sessionUsage(result: SDKResultMessage, costUsd: number | null): AgentTurnUsage {
  const totals: AgentTurnUsage = costUsd === null ? {} : { costUsd };
  const models = Object.values(result.modelUsage ?? {});
  for (const [source, field] of MODEL_USAGE_FIELDS) {
    const amounts = models.map((model) => amount(model?.[source]));
    if (amounts.length > 0 && amounts.every((value) => value !== null)) {
      totals[field] = amounts.reduce((sum, value) => sum + value, 0);
    }
  }
  return totals;
}

export interface ClaudeResultMetrics {
  turn: AgentMetric[];
  /** Null for a result whose totals are not the session's: Claude zeroes them on a crash. */
  session: AgentMetric[] | null;
  turnUsage?: AgentTurnUsage;
}

/**
 * Reads results in the order one query() reports them. The SDK reports cost as a
 * running total for the query, so a turn's cost is the change since the last result.
 */
export class ClaudeResultMeter {
  private totalCostUsd: number | null = null;
  private lastCompletedTotals: AgentTurnUsage = {};
  private startedFresh = false;

  queryStarted(resuming: boolean): void {
    this.totalCostUsd = null;
    this.lastCompletedTotals = {};
    this.startedFresh = !resuming;
  }

  private usageSinceCompletion(totals: AgentTurnUsage): AgentTurnUsage | undefined {
    const usage: AgentTurnUsage = {};
    for (const [field, total] of Object.entries(totals) as [keyof AgentTurnUsage, number][]) {
      const previous = this.lastCompletedTotals[field] ?? (this.startedFresh ? 0 : undefined);
      // A resumed query starts with the transcript's totals. After /clear the counter restarts.
      if (previous === undefined) continue;
      const delta = total >= previous ? total - previous : total;
      usage[field] = Math.round(delta * 1e10) / 1e10;
    }
    // Failed turns remain in the cumulative counter and are included at the next completion.
    this.lastCompletedTotals = { ...this.lastCompletedTotals, ...totals };
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  observe(result: SDKResultMessage, model: string | null): ClaudeResultMetrics {
    const total = amount(result.total_cost_usd);
    const previous = this.totalCostUsd;
    // A crashed run reports zero; keep counting from the last real total.
    if (total !== null && total > 0) this.totalCostUsd = total;
    const turnCost =
      total !== null && previous !== null && total >= previous ? total - previous : null;
    const tokens = turnTokens(result);
    const steps = amount(result.num_turns);
    const turn = [
      ...(model ? [{ label: "Model", value: model }] : []),
      ...duration("Elapsed", amount(result.duration_ms)),
      ...duration("Model time", amount(result.duration_api_ms)),
      ...duration("TTFT", "ttft_ms" in result ? amount(result.ttft_ms) : null),
      ...(steps !== null && steps > 1 ? [{ label: "Steps", value: String(steps) }] : []),
      ...(tokens ? [...tokensMetric(tokens), ...cacheMetric(tokens, "Cache")] : []),
      ...costMetric(turnCost),
    ];
    if (result.subtype !== "success") return { turn, session: null };
    const totals = sessionUsage(result, total);
    const turnUsage = result.is_error ? undefined : this.usageSinceCompletion(totals);
    const { inputTokens: input, outputTokens: output } = totals;
    return {
      turn,
      ...(turnUsage ? { turnUsage } : {}),
      session: [
        ...(input !== undefined && output !== undefined ? tokensMetric({ input, output }) : []),
        ...(tokens ? cacheMetric(tokens, "Cache (last turn)") : []),
        ...costMetric(total),
      ],
    };
  }
}
