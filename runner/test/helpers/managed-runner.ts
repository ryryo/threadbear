import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { MARK_NAMES } from '../../src/peer.ts';
import { pointCurrentAt } from '../../src/release.ts';
import { RunnerClient } from '../../src/client.ts';
import { PATIENCE_MS } from './patience.ts';

export const RUNNER_DIR = path.join(import.meta.dirname, '..', '..');

export function cleanRunnerEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^THREADB(EAR|ARE)_/.test(key)));
}

export function isolatedRunnerEnv(home: string): NodeJS.ProcessEnv {
  // Keep the owner marks so a developer running the test from a Threadbear
  // thread can still reach its own isolated Runner.
  const owner = Object.fromEntries(MARK_NAMES.map(name => [name, process.env[name]]));
  return {
    ...cleanRunnerEnv(),
    ...owner,
    THREADBEAR_HOME: home,
    THREADBEAR_PORT: '0',
    THREADBEAR_LOG: path.join(home, 'runner.log'),
    THREADBEAR_CLAUDE_PATH: path.join(home, 'no-claude'),
    THREADBEAR_CODEX_MAIN_DIR: path.join(home, 'no-codex'),
    THREADBEAR_ACCOUNTS_DIR: path.join(home, 'no-accounts'),
    THREADBEAR_CLAUDE_MAIN_DIR: path.join(home, 'no-main'),
    THREADBEAR_CLAUDE_MAIN_JSON: path.join(home, 'no-main.json'),
    THREADBEAR_CLI_UPDATES: 'off',
    THREADBEAR_SENTRY: 'off',
    THREADBEAR_SYNC: 'off',
    THREADBEAR_FOLLOW_MAIN: '0',
  };
}

export function configureBotFixture(home: string, port?: number): void {
  // Account discovery needs a configured account for an empty conversation.
  // No CLI runs in the fixture and the account has no login data.
  fs.mkdirSync(path.join(home, 'no-main'), { recursive: true });
  fs.writeFileSync(path.join(home, 'runner.json'), JSON.stringify({
    port, defaults: { cwd: home, accountId: 'claude-main' },
  }));
}

export const BOT_FIXTURE_REPLY = '日本語の見出し案。'.repeat(300);
export const BOT_CHIEF_FIXTURE_REQUEST = 'Create Writer and Coder from their templates, then create Draft Desk with you, Writer and Coder.';
export const BOT_CHIEF_FIXTURE_REPLY = 'Writer and Coder are ready. Draft Desk is open for your first message.';
export const BOT_CHIEF_GROUP_ACTIONS = {
  post_to_group: { request: 'Post the heading request in Draft Desk.', reply: 'I posted in Draft Desk.' },
  group_todo: { request: 'Add the heading checklist item to Draft Desk.', reply: 'I saved the checklist item.' },
  delete_group: { request: 'Archive Draft Desk after the work ends.', reply: 'I archived Draft Desk and kept its history.' },
} as const;
export const BOT_CHIEF_GROUP_POST = 'Please check the headings for today.';
export const BOT_CHIEF_GROUP_TODO = 'Check heading length.';
export const BOT_CREATE_FIXTURE_MODELS = [
  { value: 'claude-haiku-5-5', displayName: 'Fixture Haiku' },
  { value: 'claude-sonnet-4-6', displayName: 'Fixture Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
] as const;
export const BOT_FIXTURE_MEMORY_REPLY = '黄色い付箋を使う。';
export const BOT_GROUP_FIXTURE_POST = 'Draft the dimensions.';
export const BOT_GROUP_FIXTURE_UPDATE = 'I am checking the units.';
export const BOT_GROUP_FIXTURE_NOTE = 'Use metric units.';
export const BOT_GROUP_TASK_FIXTURE_POST = 'Start a background title check.';
export const BOT_GROUP_TASK_FIXTURE_TITLE = 'Background title check';
export const BOT_GROUP_TASK_FIXTURE_BRIEF = 'Check one heading in the background.';

export function installBotFixtureCli(home: string, replyGate?: string, toolFixture?: {
  trigger: string; calls: { name: string; arguments: Record<string, unknown> }[]; requireApproval?: boolean;
}, models?: typeof BOT_CREATE_FIXTURE_MODELS, rejectFirstTurn = false): string {
  const cli = path.join(home, 'claude-fixture');
  fs.writeFileSync(cli, `#!${process.execPath}
const readline = require('node:readline');
const { existsSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const session = randomUUID();
const next = (frame) => console.log(JSON.stringify({ session_id: session, uuid: randomUUID(), ...frame }));
const reply = ${JSON.stringify(BOT_FIXTURE_REPLY)};
const gate = ${JSON.stringify(replyGate ?? null)};
const fixture = ${JSON.stringify(toolFixture ?? null)};
const models = ${JSON.stringify(models ?? null)};
const chiefGroupActions = ${JSON.stringify(BOT_CHIEF_GROUP_ACTIONS)};
const limited = ${JSON.stringify(rejectFirstTurn ? path.join(home, 'fixture-first-turn-rejected') : null)};
const modelArg = process.argv.indexOf('--model');
const model = models && modelArg >= 0 ? process.argv[modelArg + 1] : 'claude-haiku-5-5';
const format = process.argv[process.argv.indexOf('--output-format') + 1];
if (format === 'json') {
  const system = process.argv[process.argv.indexOf('--system-prompt') + 1];
  process.stdin.resume();
  process.stdin.on('end', () => {
      const result = system?.includes('You write the memory summary') ? '## 覚書\\n編集担当の覚書。'
        : system?.includes('You keep the long-term memory of one group chat') ? JSON.stringify({
          changes: [{ op: 'add', text: ${JSON.stringify(BOT_GROUP_FIXTURE_NOTE)} }],
        })
      : system?.includes('You keep the memory of one Bot') ? JSON.stringify({ reply: '覚書に追加しました。',
        changes: [{ op: 'add', text: ${JSON.stringify(BOT_FIXTURE_MEMORY_REPLY)} }] }) : '{}';
    console.log(JSON.stringify({ subtype: 'success', is_error: false, result }));
  });
  return;
}
const pending = new Map();
const mcp = (method, params) => {
  const id = randomUUID();
  const done = new Promise(resolve => pending.set(id, resolve));
  next({ type: 'control_request', request_id: id, request: {
    subtype: 'mcp_message', server_name: 'threadbear', message: { jsonrpc: '2.0', id, method, params },
  } });
  return done;
};
let chiefHooks = [];
const chiefControl = (request) => {
  const id = randomUUID();
  const done = new Promise(resolve => pending.set(id, resolve));
  next({ type: 'control_request', request_id: id, request });
  return done;
};
const chiefCall = async (tool, args) => {
  const name = 'mcp__threadbear__' + tool;
  const toolUseId = randomUUID();
  next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model,
    content: [{ type: 'tool_use', id: toolUseId, name, input: args }] } });
  for (const callback_id of chiefHooks) {
    const reply = await chiefControl({ subtype: 'hook_callback', callback_id, tool_use_id: toolUseId,
      input: { hook_event_name: 'PreToolUse', tool_name: name, tool_input: args, tool_use_id: toolUseId, session_id: session, cwd: process.cwd() } });
    if (reply.subtype === 'error' || reply.response?.hookSpecificOutput?.permissionDecision === 'deny') {
      throw new Error(reply.response?.hookSpecificOutput?.permissionDecisionReason || 'Chief tool hook failed');
    }
  }
  const checked = await chiefControl({ subtype: 'can_use_tool', tool_name: name, tool_use_id: toolUseId, input: args });
  if (checked.response?.behavior !== 'allow') throw new Error('Chief tool permission was refused');
  const message = await mcp('tools/call', { name: tool, arguments: args });
  const result = message.response?.mcp_response?.result;
  const content = result?.content?.[0]?.text;
  next({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId,
    content: content || 'The fixture got no result', is_error: result?.isError === true }] } });
  if (result?.isError || typeof content !== 'string') throw new Error(content || 'The Chief tool did not respond');
  return JSON.parse(content);
};
let started = false;
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_response' && pending.has(frame.response.request_id)) {
    const id = frame.response.request_id;
    pending.get(id)(frame.response);
    pending.delete(id);
  }
  if (frame.type === 'control_request') {
    if (frame.request?.subtype === 'initialize') {
      chiefHooks = frame.request.hooks?.PreToolUse?.find(entry => entry.matcher?.includes('create_group'))?.hookCallbackIds ?? [];
    }
    const response = models && frame.request?.subtype === 'initialize' ? { models } : {};
    next({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
  }
  if (frame.type !== 'user') return;
  if (!started) {
    next({ type: 'system', subtype: 'init', model });
    started = true;
  }
  if (limited && !existsSync(limited)) {
    writeFileSync(limited, '');
    next({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour',
      utilization: 1, resetsAt: Math.ceil(Date.now() / 1000) + 5 } });
    next({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Usage limit reached'] });
    return;
  }
  const isTrigger = fixture && JSON.stringify(frame.message.content).includes(fixture.trigger);
  if (isTrigger && fixture.requireApproval) {
    const checked = await chiefControl({ subtype: 'can_use_tool', tool_name: 'Bash',
      tool_use_id: randomUUID(), input: { command: 'printf task-island-fixture' } });
    if (checked.response?.behavior !== 'allow') {
      next({ type: 'result', subtype: 'success', result: 'The fixture request was refused' });
      return;
    }
  }
  if (gate && (!fixture || isTrigger)) {
    writeFileSync(gate + '.waiting', '');
    while (!existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (isTrigger) {
    const results = [];
    for (const args of fixture.calls) results.push(await mcp('tools/call', args));
    writeFileSync(gate + '.tools-result', JSON.stringify(results));
  }
  const taskText = JSON.stringify(frame.message.content);
  const groupAction = Object.entries(chiefGroupActions).find(([, action]) => taskText.includes(action.request));
  if (groupAction) {
    const [tool, action] = groupAction;
    let text;
    try {
      const lookup = await mcp('tools/call', { name: 'list_bots', arguments: { group: 'Draft Desk' } });
      const catalog = JSON.parse(lookup.response?.mcp_response?.result?.content?.[0]?.text);
      const [group] = catalog.groups;
      const args = { teamRevision: catalog.team.revision, groupId: group.id, groupRevision: group.revision };
      if (tool === 'post_to_group') Object.assign(args, { operationId: randomUUID(), text: ${JSON.stringify(BOT_CHIEF_GROUP_POST)} });
      if (tool === 'group_todo') Object.assign(args, { action: 'add', text: ${JSON.stringify(BOT_CHIEF_GROUP_TODO)} });
      await chiefCall(tool, args);
      text = action.reply;
    } catch (error) {
      text = 'Chief fixture error: ' + error.message;
    }
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text }] } });
    next({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: text, user_message_uuid: frame.uuid });
    return;
  }
  if (taskText.includes(${JSON.stringify(BOT_GROUP_FIXTURE_POST)})) {
    await mcp('tools/call', { name: 'say', arguments: { text: ${JSON.stringify(BOT_GROUP_FIXTURE_UPDATE)} } });
  }
  if (taskText.includes(${JSON.stringify(BOT_GROUP_TASK_FIXTURE_POST)})) {
    await mcp('tools/call', { name: 'task_start', arguments: {
      title: ${JSON.stringify(BOT_GROUP_TASK_FIXTURE_TITLE)}, brief: ${JSON.stringify(BOT_GROUP_TASK_FIXTURE_BRIEF)},
      operationId: randomUUID(),
    } });
  }
  if (taskText.includes(${JSON.stringify(BOT_CHIEF_FIXTURE_REQUEST)})) {
    let text;
    try {
      const teamReply = await mcp('tools/call', { name: 'bot_team', arguments: {} });
      const team = JSON.parse(teamReply.response?.mcp_response?.result?.content?.[0]?.text);
      const chief = team.members.find(bot => bot.name === 'Chief');
      const writer = await chiefCall('create_bot', { teamRevision: team.revision, template: 'writer', name: 'Writer', operationId: randomUUID() });
      const coder = await chiefCall('create_bot', { teamRevision: writer.teamRevision, template: 'coder', name: 'Coder', operationId: randomUUID() });
      await chiefCall('create_group', { teamRevision: coder.teamRevision, title: 'Draft Desk',
        memberBotIds: [chief.id, writer.botId, coder.botId], operationId: randomUUID() });
      text = ${JSON.stringify(BOT_CHIEF_FIXTURE_REPLY)};
    } catch (error) {
      text = 'Chief fixture error: ' + error.message;
    }
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text }] } });
    next({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: text,
      ...(typeof frame.uuid === 'string' && { user_message_uuid: frame.uuid }) });
    return;
  }
  next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text: reply }] } });
  next({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', duration_ms: 1, result: reply });
});
`, { mode: 0o700 });
  return cli;
}

// Deploy's release layout, using the dependencies of this same checkout.
export function makeRelease(home: string, id: string): string {
  const dir = path.join(home, 'runner', 'releases', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(RUNNER_DIR, 'src'), path.join(dir, 'src'), { recursive: true });
  fs.copyFileSync(path.join(RUNNER_DIR, 'package.json'), path.join(dir, 'package.json'));
  fs.symlinkSync(path.join(RUNNER_DIR, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  fs.writeFileSync(path.join(dir, 'release.json'), JSON.stringify({ id, commit: 'abc1234', dirty: false, builtAt: new Date().toISOString(), node: process.version }));
  return dir;
}

export function installLaunch(home: string, current: string): string {
  const launch = path.join(home, 'runner', 'launch.mjs');
  fs.copyFileSync(path.join(RUNNER_DIR, 'launch.mjs'), launch);
  pointCurrentAt(home, current);
  return launch;
}

export function startRunner(entry: string, home: string, extra: Record<string, string> = {}) {
  let out = '';
  const proc: ChildProcess = spawn(process.execPath, [entry], {
    env: { ...isolatedRunnerEnv(home), ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout!.on('data', (d) => (out += d));
  proc.stderr!.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => proc.once('exit', (code) => r(code)));
  const listening = new Promise<number>((resolve, reject) => {
    proc.stdout!.on('data', () => {
      const m = /listening on (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    void exited.then((code) => reject(new Error(`exited ${code}: ${out}`)));
  });
  listening.catch(() => {});
  return { proc, out: () => out, listening, exited };
}

export async function connectRunner(home: string, port: number, client = 'test') {
  const token = fs.readFileSync(path.join(home, 'secrets', 'runner-token'), 'utf8').trim();
  // The runner under test runs at background priority with the rest of the
  // check, and can take longer than the usual 5 s to prove itself.
  // Under heavy load the runner's peer-process lookup can time out and close
  // with 4503 ("try again"); retry just as tb-connect.ts does.
  const end = Date.now() + 2 * PATIENCE_MS;
  for (;;) {
    let c: RunnerClient | undefined;
    try {
      c = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token, { authTimeoutMs: PATIENCE_MS });
      const notices: string[] = [];
      c.onNotification((m, p) => m === 'runner.notice' && notices.push(p.message));
      const hello = await c.call('hello', { client, version: '1' });
      await new Promise((r) => setTimeout(r, 50));
      return { c, hello, notices };
    } catch (e) {
      let code = c?.closeInfo?.code;
      if (code === undefined && c && e instanceof Error && /^connection not open \(state [23]\)/.test(e.message)) {
        const closed = await Promise.race([c.waitClosed(), new Promise<undefined>((r) => setTimeout(() => r(undefined), 500))]);
        code = closed?.code;
      }
      c?.close();
      const is4503 = code === 4503 || (e instanceof Error && /\b4503\b/.test(e.message));
      if (Date.now() >= end || !is4503) throw e;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

// The port the nth runner the supervisor started listens on.
export async function nthListening(out: () => string, n: number, ms = PATIENCE_MS): Promise<number> {
  const end = Date.now() + ms;
  for (;;) {
    const ports = [...out().matchAll(/listening on (\d+)/g)].map((m) => Number(m[1]));
    if (ports.length >= n) return ports[n - 1];
    if (Date.now() > end) throw new Error(`no listening line #${n}:\n${out()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
