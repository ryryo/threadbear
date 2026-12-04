import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acpPromptUsage, addAcpPromptUsage } from '../../src/adapters/acp/prompt-usage.ts';

test('ACP prompt usage accepts measured shapes, adds distinct prompts, rejects malformed counts', () => {
  const gemini = acpPromptUsage('antigravity', { totalTokens: 13426, inputTokens: 2171, outputTokens: 28, thoughtTokens: 26, cachedReadTokens: 11227, cachedWriteTokens: 0 });
  assert.deepEqual(gemini, { inputTokens: 2171, outputTokens: 28, cacheReadTokens: 11227, cacheWriteTokens: 0 });
  const devin = acpPromptUsage('devin', { totalTokens: 24093, inputTokens: 24067, outputTokens: 26 });
  assert.deepEqual(devin, { inputTokens: 24067, outputTokens: 26, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.deepEqual(addAcpPromptUsage(gemini, devin), { inputTokens: 26238, outputTokens: 54, cacheReadTokens: 11227, cacheWriteTokens: 0 });
  assert.equal(acpPromptUsage('devin', { totalTokens: 10, inputTokens: 8, outputTokens: 1, cachedReadTokens: Number.NaN }), undefined);
  assert.equal(acpPromptUsage('antigravity', { totalTokens: 10, inputTokens: 8, outputTokens: 1 }), undefined);
});

test('Devin usage separates cached tokens from cache-inclusive input without counting them twice', () => {
  const measured = { totalTokens: 18124, inputTokens: 17968, outputTokens: 156, cachedReadTokens: 640 };
  assert.deepEqual(acpPromptUsage('devin', measured), { inputTokens: 17328, outputTokens: 156, cacheReadTokens: 640, cacheWriteTokens: 0 });
  assert.equal(acpPromptUsage('antigravity', measured), undefined);
  assert.equal(acpPromptUsage('devin', { ...measured, cachedReadTokens: 17969 }), undefined);
});
