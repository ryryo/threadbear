// Dependency-free validation for ACP end-turn usage. A count is accepted only
// when the reported total exactly proves the input/output/cache breakdown.
export type AcpUsageCounts = { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
export function acpPromptUsage(provider: string, raw: unknown): AcpUsageCounts | undefined {
  if (provider !== 'antigravity' && provider !== 'devin' || !raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const n = (key: string) => typeof o[key] === 'number' && Number.isFinite(o[key] as number) && (o[key] as number) >= 0 ? o[key] as number : undefined;
  const total = n('totalTokens'), input = n('inputTokens'), output = n('outputTokens');
  if (total === undefined || input === undefined || output === undefined) return undefined;
  const cacheRead = n('cachedReadTokens') ?? 0;
  const cacheWrite = n('cachedWriteTokens') ?? 0;
  if ((o.cachedReadTokens !== undefined && n('cachedReadTokens') === undefined) || (o.cachedWriteTokens !== undefined && n('cachedWriteTokens') === undefined)) return undefined;
  if (input + output + cacheRead + cacheWrite !== total) return undefined;
  return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite };
}
export function addAcpPromptUsage(a: AcpUsageCounts | undefined, b: AcpUsageCounts | undefined): AcpUsageCounts | undefined {
  if (!a) return b;
  if (!b) return a;
  return { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens, cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens, cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens };
}
