import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/app.rs');
const groups = read('../src/bots/groups.rs');
const profile = read('../src/bots/profile_panel.rs');

function section(source: string, start: string, end: string): string {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `Missing ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `Missing ${end}`);
  return source.slice(first, last);
}

test('a positive Group commit notice is kept by Group even on another view and never opens a panel', () => {
  assert.ok(app.includes('"bots.groups.memoryUpdated" => self.note_group_memory_updated(&params, cx)'));
  const receipt = section(groups, 'fn note_group_memory_updated(', 'fn group_memory_notice(');
  assert.match(receipt, /params\["groupId"\]\.as_str\(\)/);
  assert.match(receipt, /params\["changed"\]\s*\.as_u64\(\)[^]*changed > 0/);
  assert.doesNotMatch(receipt, /original_group_memory_view|profile_panel\.active/);
  assert.match(receipt, /memory_notices\.insert\(id\.clone\(\), notice\)/);
  assert.doesNotMatch(receipt, /open_original_group_memory|open_bot_panel|memory\.approve|entryId/);
});

test('the existing native Memory button shows localized news and opens the original Group Memory only on click', () => {
  const label = 'Memory updated';
  const tip = 'Memory updated. Open Group memory';
  for (const [locale, translated] of [['en', label], ['ja', 'メモリを更新しました']]) {
    const strings = JSON.parse(read(`../../core/i18n/${locale}.json`)) as Record<string, string>;
    assert.equal(strings[label], translated);
    assert.ok(strings[tip]);
  }
  const button = section(groups, 'fn render_group_memory_button(', 'fn render_group_detail(');
  assert.match(button, /bot_button\("group-memory", label, self\.bots\.busy\)/);
  assert.match(button, /tr!\("Memory updated"\)[^]*tr!\("Group memory"\)/);
  assert.match(button, /tooltip\(tr!\("Memory updated\. Open Group memory"\)\)/);
  assert.match(button, /\.on_click[^]*original_group_memory_view\(&id\) != Some\(selection\)/);
  assert.match(button, /group_memory_notice\(&id\) != notice/);
  assert.match(button, /open_original_group_memory\(id\.clone\(\), cx\)/);
  assert.match(section(groups, 'fn render_group_detail(', 'if detail.queued'), /render_group_memory_button\(group, cx\)/);
});

test('switching Groups invalidates the old click and keeps each Group news for the same connection', () => {
  assert.match(section(groups, 'fn set_selection(', 'impl Threadbear'), /if self\.selected != id[^]*invalidate_group_memory_view\(\)/);
  assert.match(section(groups, 'fn open_bot_groups(', 'fn note_group_activity('), /if !self\.bots\.groups\.visible[^]*invalidate_group_memory_view\(\)/);
  const guard = section(groups, 'fn original_group_memory_view(', 'fn group_title(');
  assert.match(guard, /home_page\(\) == Some\(SidebarMode::Bots\)/);
  assert.match(guard, /original_group_memory_selected\(id\)/);
  const current = section(groups, 'fn group_memory_notice(', 'fn load_group_roster(');
  assert.match(current, /memory_notices\s*\.get\(id\)/);
  assert.match(current, /Some\(notice\.session\) == self\.client\.connected_session\(\)/);
  assert.match(current, /Instant::now\(\) < notice\.expires_at/);
  assert.match(groups, /GROUP_MEMORY_NOTICE_TIME: Duration = Duration::from_millis\(3_200\)/);
  assert.match(groups, /memory_notices\.get\(&id\) == Some\(&notice\)/);
  assert.match(groups, /memory_notices\.remove\(&id\)/);
});

test('the original lease opens the summary for the same Group view and revokes stale replies', () => {
  assert.match(profile, /Self::GroupMemory \{ \.\. \} => "\/group-memory"/);
  assert.match(profile, /Self::GroupMemory \{ id, selection \} =>[^]*original_group_memory_view\(id\) == Some\(\*selection\)/);
  const open = section(profile, 'fn open_original_group_memory(', 'fn open_original_group_settings(');
  assert.match(open, /open_bot_panel\(Target::GroupMemory \{ id, selection \}, cx\)/);
  const lease = section(profile, 'fn open_bot_panel(', 'fn manage_profile_memory(');
  assert.match(lease, /Target::GroupMemory \{ id, \.\. \} => json!\(\{ "groupId": id \}\)/);
  assert.match(lease, /bots\.view_revision == revision[^]*target\.visible\(this\)[^]*connected_session\(\) == Some\(connected\)/);
  assert.match(lease, /this\.revoke_profile\(lease\.id, None, cx\)/);
  assert.match(section(profile, 'fn dismiss_bot_profile(', 'fn render_original_profile('), /self\.revoke_profile\(view\.id, None, cx\)/);
});
