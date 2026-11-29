import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const cards = read('../src/rows/cards.rs');
const rows = read('../src/rows.rs');
const thread = read('../src/thread.rs');

function section(source: string, start: string, end: string): string {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `Missing ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `Missing ${end}`);
  return source.slice(first, last);
}

test('the visible native card reads its details and consumes the receipt once', () => {
  assert.match(cards, /"group_task_work_folder"/);
  assert.match(cards, /"bots\.groups\.taskFolderApproval"/);
  const card = section(cards, 'fn group_task_folder_card(', 'fn approval_buttons(');
  assert.ok(card.includes('!self.rows.folder_approvals.contains_key(&row.id)'));
  assert.ok(card.includes('cx.defer(move |cx|'));
  assert.ok(card.includes('this.load_group_task_folder(row, seq, cx)'));
  assert.match(card, /\.on_click[^]*load_group_task_folder\(/);
  assert.match(card, /FolderApprovalPhase::Ready[^]*approval_payload\(/);
  assert.match(card, /tr!\("Allow"\),\s*true,\s*ready\.is_some\(\)\s*&&\s*!busy,\s*None,/);
  const wire = section(cards, 'fn load_group_task_folder(', 'fn group_task_folder_card(');
  assert.match(wire, /"action": "read", "threadId": [^,]+, "approvalId": [^,}\n]+/);
  assert.match(wire, /"action": "respond", "threadId": [^,]+, "approvalId": [^,]+,[^]*"receipt": [^,]+, "decision":/);
  assert.match(wire, /state\.phase\.begin_response\(\)/);
  assert.match(wire, /FolderApprovalPhase::Submitted/);
  assert.match(wire, /FolderApprovalPhase::AnswerFailed/);
  assert.match(wire, /respond_approval\(&id, "deny", None, None, cx\)/);
  assert.doesNotMatch(wire, /set_start_request|error\.message|allowAlways/);
  const phase = section(cards, 'impl FolderApprovalPhase', 'async fn call_group_task_folder');
  assert.match(phase, /!receipt\.is_empty\(\) && input\.as_object\(\)\.is_some_and\(\|fields\| !fields\.is_empty\(\)\)/);
  assert.match(phase, /let Self::Ready \{ receipt, \.\. \} = self else \{\s*return None;[^]*\*self = Self::Responding/);
});

test('generic Return and stacked approval cannot allow the placeholder', () => {
  assert.match(section(thread, 'fn allow_sole_approval(', 'fn set_card_picks('), /requires_group_task_folder_review\(item\)/);
  assert.match(section(rows, 'RowContent::Approval(item) if item.resolution', 'RowContent::Question(item)'), /is_group_task_folder_request\(&item\.request\)[^]*stacked_approval_card/);
  assert.match(section(cards, 'fn respond_queued(', 'fn respond_approval('), /requires_group_task_folder_review\(&item\)/);
  assert.match(section(cards, 'fn respond_approval(', 'fn load_start_request('), /requires_group_task_folder_review\(item\)/);
});

test('the private payload stays in the native row cache and is invalidated when its binding changes', () => {
  assert.match(rows, /folder_approvals: HashMap/);
  assert.match(section(thread, 'fn apply(', 'fn send('), /prune_group_task_folder_rows\(/);
  assert.match(section(thread, 'fn set_kept(', 'fn trim_kept('), /clear_group_task_folder_approvals\(/);
  const binding = section(cards, 'fn group_task_folder_site(', 'fn load_group_task_folder(');
  assert.match(binding, /Arc::ptr_eq/);
  assert.match(binding, /is_showing\(/);
  assert.match(binding, /connected_session\(\)/);
  assert.match(binding, /seq ==/);
  assert.match(binding, /resolution\.is_none\(\)/);
  assert.match(binding, /cx\.observe\(&app/);
  assert.match(binding, /cx\.observe\(&dock/);
  const completion = section(cards, 'fn load_group_task_folder(', 'fn group_task_folder_card(');
  assert.match(completion, /this\.group_task_folder_matches\(/);
  assert.match(completion, /serial/);
});

test('the shared payload renderer keeps every folder detail, including invisible whitespace', () => {
  const payload = section(cards, 'fn approval_payload(', 'fn start_request_payload(');
  assert.match(payload, /is_group_task_folder_request\(request\)[^]*group_task_folder_fields\(input\)[^]*fields_text|is_group_task_folder_request\(request\)[^]*fields_text[^]*group_task_folder_fields\(input\)/);
  const fields = section(cards, 'fn group_task_folder_fields(', 'fn approval_payload(');
  assert.match(fields, /\.as_object\(\)/);
  assert.match(fields, /ApprovalText::shown_exactly/);
  assert.ok(fields.includes(String.raw`.replace('\n',`));
  assert.match(fields, /value\.to_string\(\)/);
});
