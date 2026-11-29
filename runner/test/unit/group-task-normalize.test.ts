import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AcpNormalizer } from '../../src/adapters/acp/normalize.ts';
import { CodexNormalizer } from '../../src/adapters/codex/normalize.ts';
import type { NormalizerContext } from '../../src/adapters/context.ts';
import { GROUP_TASK_FAILED, GROUP_TASK_TITLE, GROUP_TASK_TOOL_NAME } from '../../src/threadbear-tool-names.ts';

const payload = { title: 'fixture-title', brief: 'fixture-brief', folder: '/synthetic/fixture-path', operationId: 'fixture-operation' };
const receipt = 'Started task 418d0736-1303-4ce0-87ab-f1d18ea0a345 in thread 722945fc-25ba-4692-9b33-415a88bc0894.';
const unsafe = `Task 418d0736-1303-4ce0-87ab-f1d18ea0a345 could not start: ${JSON.stringify(payload)} ${'x'.repeat(70_000)}`;
const mcp = { _meta: { is_mcp_tool_call: true, mcp: { server: 'threadbear', tool: 'task_start' } } };
const image = { type: 'image', data: 'fixture-image', mimeType: 'image/png' };
const diff = { type: 'diff', path: payload.folder, newText: payload.brief };
const group = { groupTaskTool: GROUP_TASK_TOOL_NAME };

function fixtures() {
  const writes: string[] = [];
  const ctx: NormalizerContext = {
    cwd: '/w', readFile: () => null, copyBlob: () => null,
    saveBlob: () => { writes.push('blob'); return '/blob'; },
    saveImage: (_data, mediaType) => { writes.push('image'); return { path: '/image', mediaType }; },
    saveDataUrl: () => { writes.push('data-url'); return { path: '/image', mediaType: 'image/png' }; },
  };
  return { writes, ctx };
}

const call = (itemId: string) => ({ kind: 'event', event: {
  type: 'tool.call', itemId, name: GROUP_TASK_TOOL_NAME, kind: 'mcp', title: GROUP_TASK_TITLE, input: {},
} });
const result = (itemId: string, ok: boolean, text: string) => ({ kind: 'event', event: {
  type: 'tool.result', itemId, ok, text, truncated: false, images: [],
} });
const genericAcp = { sessionUpdate: 'tool_call', title: payload.title, kind: 'other', status: 'in_progress', rawInput: payload, locations: [{ path: payload.folder }], content: [diff] };
const acpEnd = { sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: { output: unsafe }, content: [image] };

test('ACP buffers a generic Group start and its diff until structured MCP identity arrives', () => {
  const { ctx, writes } = fixtures();
  const n = new AcpNormalizer(ctx, group);
  assert.deepEqual(n.handle({ ...genericAcp, toolCallId: 'late' }), []);
  assert.deepEqual(n.handle({ ...acpEnd, ...mcp, toolCallId: 'late' }), [call('late'), result('late', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(writes, []);
});

test('ACP does not publish an incomplete MCP identity and accepts the structured Grok wrapper', () => {
  const { ctx, writes } = fixtures();
  const n = new AcpNormalizer(ctx, group);
  assert.deepEqual(n.handle({ ...genericAcp, toolCallId: 'incomplete', _meta: { mcp: { server: 'threadbear', tool: '' } } }), []);
  assert.deepEqual(n.handle({ ...acpEnd, ...mcp, toolCallId: 'incomplete' }), [call('incomplete'), result('incomplete', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(n.handle({ ...genericAcp, toolCallId: 'grok', title: 'use_tool', _meta: { 'x.ai/tool': { name: 'use_tool', kind: 'use_tool' } }, rawInput: {} }), []);
  assert.deepEqual(n.handle({ ...acpEnd, toolCallId: 'grok', rawOutput: { type: 'MCP', server_name: 'threadbear', tool_name: 'task_start', output: { OkayOutput: receipt } } }), [call('grok'), result('grok', true, receipt)]);
  assert.deepEqual(writes, []);
});

test('ACP recognizes a start receipt without copying other content and fails a reported MCP error', () => {
  const { ctx, writes } = fixtures();
  const n = new AcpNormalizer(ctx, group);
  const content = [{ type: 'content', content: { type: 'text', text: receipt } }, image, diff];
  assert.deepEqual(n.handle({ ...genericAcp, ...mcp, toolCallId: 'valid' }), [call('valid')]);
  assert.deepEqual(n.handle({ ...acpEnd, content, toolCallId: 'valid' }), [result('valid', true, receipt)]);
  assert.deepEqual(n.handle({ ...acpEnd, ...mcp, content, rawOutput: { isError: true }, toolCallId: 'error' }), [call('error'), result('error', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(writes, []);
});

test('ACP closes shown Group rows with fixed text and discards unresolved starts and stale updates', () => {
  const { ctx, writes } = fixtures();
  const n = new AcpNormalizer(ctx, group);
  n.handle({ ...genericAcp, toolCallId: 'unresolved' });
  n.handle({ ...genericAcp, ...mcp, toolCallId: 'closed' });
  assert.deepEqual(n.closeOpen(payload.brief), [result('closed', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(n.handle({ ...acpEnd, ...mcp, toolCallId: 'unresolved' }), []);
  assert.deepEqual(n.handle({ ...acpEnd, toolCallId: 'closed' }), []);
  assert.deepEqual(n.handle({ ...acpEnd, ...mcp }), []);
  assert.deepEqual(n.closeOpen(payload.brief), []);
  assert.deepEqual(writes, []);
});

test('ACP leaves exact non-Group tools, other MCP servers, and title-only calls rich', () => {
  for (const [opts, identity] of [[{}, mcp], [group, { _meta: { mcp: { server: 'elsewhere', tool: 'task_start' } } }], [group, {}]] as const) {
    const { ctx, writes } = fixtures();
    const n = new AcpNormalizer(ctx, opts);
    const out = n.handle({ ...genericAcp, ...identity, title: GROUP_TASK_TOOL_NAME, toolCallId: 'ordinary' });
    out.push(...n.handle({ ...acpEnd, rawOutput: 'ordinary text', toolCallId: 'ordinary' }));
    assert.partialDeepStrictEqual(out[0], { event: { type: 'tool.call', input: payload } });
    assert.partialDeepStrictEqual(out[1], { event: { type: 'edit.diff', path: payload.folder } });
    assert.partialDeepStrictEqual(out[2], { event: { type: 'tool.result', text: 'ordinary text', images: [{ path: '/image' }] } });
    assert.deepEqual(writes, ['image']);
  }
});

const dynamic = { type: 'dynamicToolCall', tool: 'task_start', namespace: 'threadbear' };
const codexMcp = { type: 'mcpToolCall', tool: 'task_start', server: 'threadbear' };
const dynamicOutput = { contentItems: [{ type: 'inputText', text: unsafe }, { type: 'inputImage', imageUrl: 'data:image/png;base64,fixture-image' }] };
const mcpOutput = { result: { content: [{ type: 'text', text: unsafe }, image, { type: 'resource_link', uri: payload.folder }] } };

for (const [identity, unknownIdentity, output] of [[dynamic, { namespace: null }, dynamicOutput], [codexMcp, { server: undefined }, mcpOutput]] as const) {
  test(`Codex ${identity.type} buffers an ambiguous start, drops unattributed progress and sanitizes a successful failure`, () => {
    const { ctx, writes } = fixtures();
    const n = new CodexNormalizer(ctx, group);
    assert.deepEqual(n.handle('item/started', { item: { ...identity, ...unknownIdentity, id: 'late', arguments: payload } }), []);
    assert.deepEqual(n.handle('item/mcpToolCall/progress', { itemId: 'late', message: payload.brief }), []);
    assert.deepEqual(n.handle('item/completed', { item: { ...identity, ...output, id: 'late', status: 'completed', success: true } }), [call('late'), result('late', false, GROUP_TASK_FAILED)]);
    assert.deepEqual(writes, []);
  });
}

test('Codex reconstructs a safe receipt on completion only, and remembers a known identity across sparse frames', () => {
  const { ctx, writes } = fixtures();
  const n = new CodexNormalizer(ctx, group);
  assert.deepEqual(n.handle('item/mcpToolCall/progress', { itemId: 'missing-start', message: payload.brief }), []);
  assert.deepEqual(n.handle('item/completed', { item: { ...dynamic, id: 'missing-start', success: true, arguments: payload, contentItems: [{ type: 'inputText', text: receipt }, dynamicOutput.contentItems[1]] } }), [call('missing-start'), result('missing-start', true, receipt)]);
  assert.deepEqual(n.handle('item/started', { item: { ...codexMcp, id: 'sparse', arguments: payload } }), [call('sparse')]);
  assert.deepEqual(n.handle('item/completed', { item: { id: 'sparse', status: 'completed', ...mcpOutput } }), [result('sparse', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(n.handle('item/completed', { item: { ...dynamic, ...dynamicOutput, success: true } }), []);
  assert.deepEqual(writes, []);
});

test('Codex turn end drops buffered starts, safely closes known rows, and ignores stale progress and completions', () => {
  const { ctx, writes } = fixtures();
  const n = new CodexNormalizer(ctx, group);
  n.handle('turn/started', { turn: { id: 'first' } });
  n.handle('item/started', { item: { ...dynamic, namespace: null, id: 'unresolved', arguments: payload } });
  n.handle('item/started', { item: { ...codexMcp, id: 'closed', arguments: payload } });
  assert.deepEqual(n.handle('turn/completed', { turn: { id: 'first', status: 'interrupted' } }).filter((o) => o.kind === 'event'), [result('closed', false, GROUP_TASK_FAILED)]);
  assert.deepEqual(n.handle('item/completed', { item: { ...dynamic, ...dynamicOutput, id: 'unresolved', success: true } }), []);
  assert.deepEqual(n.handle('item/completed', { item: { type: 'mcpToolCall', id: 'closed', status: 'completed', ...mcpOutput } }), []);
  assert.deepEqual(n.handle('item/mcpToolCall/progress', { itemId: 'closed', message: payload.folder }), []);
  assert.deepEqual(n.closeOpen(payload.folder), []);
  assert.deepEqual(writes, []);
});

test('Codex preserves rich ordinary rows, including a buffered ordinary call with start-only arguments', () => {
  for (const [opts, start, finish] of [[{}, dynamic, dynamic], [group, { ...dynamic, namespace: 'elsewhere' }, { ...dynamic, namespace: 'elsewhere' }], [group, { ...dynamic, namespace: null }, { ...dynamic, namespace: null }]] as const) {
    const { ctx, writes } = fixtures();
    const n = new CodexNormalizer(ctx, opts);
    const out = n.handle('item/started', { item: { ...start, id: 'ordinary', arguments: payload } });
    out.push(...n.handle('item/completed', { item: { ...finish, id: 'ordinary', success: true, contentItems: [{ type: 'inputText', text: 'ordinary text' }, dynamicOutput.contentItems[1]] } }));
    assert.partialDeepStrictEqual(out[0], { event: { type: 'tool.call', input: payload } });
    assert.partialDeepStrictEqual(out[1], { event: { type: 'tool.result', ok: true, text: 'ordinary text', images: [{ path: '/image' }] } });
    assert.deepEqual(writes, ['data-url']);
  }
});
