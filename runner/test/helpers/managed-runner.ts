import fs from 'node:fs';
import path from 'node:path';
import { MARK_NAMES } from '../../src/peer.ts';
import { pointCurrentAt } from '../../src/release.ts';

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
    port, defaults: { cwd: home, accountId: 'claude-main' }, experiments: { nativeBots: true },
  }));
}

export const BOT_FIXTURE_REPLY = '日本語の見出し案。'.repeat(300);
export const BOT_FIXTURE_MEMORY_REPLY = '黄色い付箋を使う。';
export const BOT_REVIEW_FIXTURE_INPUT = 'レビュー試験用の編集ルールを確認する。';
export const BOT_REVIEW_FIXTURE_NOTES = Array.from({ length: 8 }, (_, index) => `レビュー試験用の覚書 ${index + 1}`);
export const BOT_REVIEW_FIXTURE_REREAD = '追加の読み直しで見つかった規則';
export const BOT_REVIEW_FIXTURE_RELEASE = 'fixture-release-review-reread';
export const BOT_GROUP_REVIEW_FIXTURE_INPUT = '定例資料確認';
export const BOT_GROUP_REVIEW_LANGUAGE_INPUT = '資料票確認';
export const BOT_GROUP_REVIEW_FIXTURE_NOTE = '定例資料は一枚に収める';
export const BOT_GROUP_OWNER_RETRY_INPUT = '再試行の試験：会議資料には版番号を書く。';
export const BOT_GROUP_OWNER_RETRY_NOTE = '会議資料には版番号を書く。';
export const BOT_GROUP_OWNER_RETRY_TRACE = 'fixture-group-owner-review-retry.jsonl';
export const BOT_GROUP_FIXTURE_TRIGGER = '途中発言の試験を開始';
export const BOT_GROUP_FIXTURE_STEP = 'いま見出しの並びを確認しています。';
export const BOT_GROUP_FIXTURE_RELEASE = 'fixture-release-group-step';
export const BOT_GROUP_FOLDER_PROBE = '作業フォルダを確認してください';
export const BOT_GROUP_FOLDER_TRACE = 'fixture-group-work-folder.jsonl';
export const BOT_GROUP_TASK_FOLDER_APPROVAL_TRIGGER = '追加Taskの実行先を承認してください';
export const BOT_GROUP_TASK_FOLDER_APPROVAL_INPUT = 'fixture-group-task-folder.json';
export const BOT_GROUP_TASK_FOLDER_APPROVAL_TITLE = 'Group Taskのフォルダ承認';
export const BOT_GROUP_TASK_FOLDER_APPROVAL_BRIEF = `${BOT_GROUP_FOLDER_PROBE}\n二行目もすべて確認してください。`;
export const BOT_TASK_APPROVAL_TRIGGER = 'Task approval fixture';
export const BOT_TASK_APPROVAL_REPLY = 'The fixture received the Task approval.';
export const BOT_TASK_QUESTION_TRIGGER = 'Task question fixture';
export const BOT_TASK_SECRET_TRIGGER = 'Task secret fixture';
const BOT_TASK_APPROVAL_COMMAND = "printf 'First line\\n'\nprintf 'Last line of the Task approval\\n'";
export const BOT_CREATE_FIXTURE_MODELS = [
  { value: 'claude-haiku-5-5', displayName: 'Fixture Haiku' },
  { value: 'claude-sonnet-4-6', displayName: 'Fixture Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'high'] },
] as const;

export function installBotFixtureCli(home: string, replyGate?: string, toolFixture?: {
  trigger: string; calls: { name: string; arguments: Record<string, unknown> }[];
}, models?: typeof BOT_CREATE_FIXTURE_MODELS, rejectFirstTurn = false, executionTrace?: string): string {
  const cli = path.join(home, 'claude-fixture');
  fs.writeFileSync(cli, `#!${process.execPath}
const readline = require('node:readline');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const flag = name => {
  const index = process.argv.indexOf(name);
  return index === -1 ? process.argv.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1) : process.argv[index + 1];
};
const trace = ${JSON.stringify(executionTrace ?? null)};
const session = (trace && (flag('--resume') || flag('--session-id'))) || randomUUID();
const next = (frame) => console.log(JSON.stringify({ session_id: session, uuid: randomUUID(), ...frame }));
const reply = ${JSON.stringify(BOT_FIXTURE_REPLY)};
const gate = ${JSON.stringify(replyGate ?? null)};
const fixture = ${JSON.stringify(toolFixture ?? null)};
const models = ${JSON.stringify(models ?? null)};
const limited = ${JSON.stringify(rejectFirstTurn ? path.join(home, 'fixture-first-turn-rejected') : null)};
let model = (models && flag('--model')) || 'claude-haiku-5-5';
let effort = flag('--effort');
const format = process.argv[process.argv.indexOf('--output-format') + 1];
if (format === 'json') {
  const system = process.argv[process.argv.indexOf('--system-prompt') + 1];
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', text => { input += text; });
  process.stdin.on('end', async () => {
    const groupReview = system?.includes('You keep the long-term memory of one group chat');
    if (groupReview && input.includes(${JSON.stringify(BOT_GROUP_OWNER_RETRY_INPUT)})) {
      const retryTrace = ${JSON.stringify(path.join(home, BOT_GROUP_OWNER_RETRY_TRACE))};
      const first = !existsSync(retryTrace);
      appendFileSync(retryTrace, JSON.stringify({ outcome: first ? 'failed' : 'answered', sawReply: input.includes(reply.slice(0, 50)) }) + '\\n');
      if (first) {
        console.log(JSON.stringify({ subtype: 'error_during_execution', is_error: true, result: 'Synthetic first Group review failure' }));
        return;
      }
      const changes = [{ op: 'add', text: ${JSON.stringify(BOT_GROUP_OWNER_RETRY_NOTE)} }];
      console.log(JSON.stringify({ subtype: 'success', is_error: false, result: JSON.stringify({ changes }) }));
      return;
    }
    const selectedLanguage = input.includes(${JSON.stringify(BOT_GROUP_REVIEW_LANGUAGE_INPUT)}) && input.includes('in Japanese (日本語)');
    if (groupReview && (input.includes(${JSON.stringify(BOT_GROUP_REVIEW_FIXTURE_INPUT)}) || selectedLanguage)) {
      const changes = [{ op: 'add', text: ${JSON.stringify(BOT_GROUP_REVIEW_FIXTURE_NOTE)}, team: true }];
      console.log(JSON.stringify({ subtype: 'success', is_error: false, result: JSON.stringify({ changes }) }));
      return;
    }
    if (system?.includes('You keep the long-term memory of one Bot') && input.includes(${JSON.stringify(BOT_REVIEW_FIXTURE_INPUT)})) {
      const notes = ${JSON.stringify(BOT_REVIEW_FIXTURE_NOTES)};
      const reread = input.includes(notes[0]);
      const release = ${JSON.stringify(path.join(home, BOT_REVIEW_FIXTURE_RELEASE))};
      if (reread) while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 20));
      const changes = (reread ? [${JSON.stringify(BOT_REVIEW_FIXTURE_REREAD)}] : notes).map(text => ({ op: 'add', text }));
      console.log(JSON.stringify({ subtype: 'success', is_error: false, result: JSON.stringify({ changes }) }));
      return;
    }
    const result = system?.includes('You write the memory summary') ? '## 覚書\\n編集担当の覚書。'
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
let started = false;
readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_response' && pending.has(frame.response.request_id)) {
    const id = frame.response.request_id;
    pending.get(id)(frame.response);
    pending.delete(id);
  }
  if (frame.type === 'control_request') {
    if (trace && frame.request?.subtype === 'set_model' && typeof frame.request.model === 'string') model = frame.request.model;
    if (trace && frame.request?.subtype === 'apply_flag_settings' && Object.hasOwn(frame.request.settings, 'effortLevel')) {
      effort = frame.request.settings.effortLevel;
    }
    const response = models && frame.request?.subtype === 'initialize' ? { models } : {};
    next({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response } });
  }
  if (frame.type !== 'user') return;
  if (trace) appendFileSync(trace, JSON.stringify({ session, model, effort, inputId: frame.uuid, resume: flag('--resume'), fresh: flag('--session-id') }) + '\\n');
  if (!started) {
    next({ type: 'system', subtype: 'init', model });
    started = true;
  }
  if (trace && typeof frame.uuid === 'string') {
    next({ type: 'command_lifecycle', command_uuid: frame.uuid, state: 'started' });
  }
  if (limited && !existsSync(limited)) {
    writeFileSync(limited, '');
    next({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour',
      utilization: 1, resetsAt: Math.ceil(Date.now() / 1000) + 5 } });
    next({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Usage limit reached'] });
    return;
  }
  const isTrigger = fixture && JSON.stringify(frame.message.content).includes(fixture.trigger);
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
  if (taskText.includes(${JSON.stringify(BOT_GROUP_TASK_FOLDER_APPROVAL_TRIGGER)})) {
    const { folder } = JSON.parse(require('node:fs').readFileSync(${JSON.stringify(path.join(home, BOT_GROUP_TASK_FOLDER_APPROVAL_INPUT))}, 'utf8'));
    const name = 'mcp__threadbear__task_start';
    const toolUseId = randomUUID();
    const args = { title: ${JSON.stringify(BOT_GROUP_TASK_FOLDER_APPROVAL_TITLE)},
      brief: ${JSON.stringify(BOT_GROUP_TASK_FOLDER_APPROVAL_BRIEF)}, folder, operationId: 'native-group-task-folder' };
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model,
      content: [{ type: 'tool_use', id: toolUseId, name, input: args }] } });
    const requestId = randomUUID();
    const allowed = new Promise(resolve => pending.set(requestId, resolve));
    next({ type: 'control_request', request_id: requestId, request: {
      subtype: 'can_use_tool', tool_name: name, tool_use_id: toolUseId, input: args,
    } });
    const gateResult = await allowed;
    const result = gateResult.response?.behavior === 'allow'
      ? await mcp('tools/call', { name: 'task_start', arguments: args })
      : { error: 'The Task tool was declined.' };
    next({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: JSON.stringify(result) }] } });
  }
  if (taskText.includes(${JSON.stringify(BOT_TASK_SECRET_TRIGGER)})) {
    await mcp('tools/call', { name: 'ask_secret', arguments: { label: 'Synthetic Task secret', reason: 'Isolated Task fixture' } });
  }
  const taskQuestion = taskText.includes(${JSON.stringify(BOT_TASK_QUESTION_TRIGGER)});
  if (taskQuestion || taskText.includes(${JSON.stringify(BOT_TASK_APPROVAL_TRIGGER)})) {
    const requestId = randomUUID();
    const toolUseId = randomUUID();
    const toolName = taskQuestion ? 'AskUserQuestion' : 'Bash';
    const input = taskQuestion ? { questions: [{ question: 'Which version should the task use?', header: 'Version',
      multiSelect: false, options: [{ label: 'First draft' }, { label: 'Second draft' }] }] }
      : { command: ${JSON.stringify(BOT_TASK_APPROVAL_COMMAND)} };
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model,
      content: [{ type: 'tool_use', id: toolUseId, name: toolName, input }] } });
    const answered = new Promise(resolve => pending.set(requestId, resolve));
    next({ type: 'control_request', request_id: requestId, request: {
      subtype: 'can_use_tool', tool_name: toolName, tool_use_id: toolUseId, input,
    } });
    const answer = await answered;
    const text = taskQuestion ? JSON.stringify(answer.response?.updatedInput?.answers ?? {})
      : answer.response?.behavior === 'allow' ? ${JSON.stringify(BOT_TASK_APPROVAL_REPLY)} : 'The Task approval was denied.';
    next({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] } });
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text }] } });
    next({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', result: text });
    return;
  }
  if (JSON.stringify(frame.message.content).includes(${JSON.stringify(BOT_GROUP_FIXTURE_TRIGGER)})) {
    if (typeof frame.uuid === 'string') {
      next({ type: 'command_lifecycle', command_uuid: frame.uuid, state: 'started', session_id: undefined });
    }
    const step = ${JSON.stringify(BOT_GROUP_FIXTURE_STEP)};
    const tool = randomUUID();
    next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [
      { type: 'text', text: step }, { type: 'tool_use', id: tool, name: 'Glob', input: { pattern: '*.md' } }
    ] } });
    next({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tool, content: 'fixture.md' }] } });
    const release = ${JSON.stringify(path.join(home, BOT_GROUP_FIXTURE_RELEASE))};
    while (!existsSync(release)) await new Promise(resolve => setTimeout(resolve, 20));
  }
  if (taskText.includes(${JSON.stringify(BOT_GROUP_FOLDER_PROBE)})) {
    appendFileSync(${JSON.stringify(path.join(home, BOT_GROUP_FOLDER_TRACE))},
      JSON.stringify({ id: frame.uuid, cwd: process.cwd() }) + '\\n');
  }
  next({ type: 'assistant', message: { id: randomUUID(), role: 'assistant', model, content: [{ type: 'text', text: reply }] } });
  next({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', duration_ms: 1, result: reply,
    ...(trace && { user_message_uuid: frame.uuid }) });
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
