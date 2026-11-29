import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const teams = readFileSync(new URL('../src/bots/teams.rs', import.meta.url), 'utf8');
const feature = readFileSync(new URL('../../../features/bots.feature', import.meta.url), 'utf8');

function section(start: string, end: string): string {
  const from = teams.indexOf(start);
  const to = teams.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `missing Team UI section ${start}`);
  return teams.slice(from, to);
}

test('Chief rows follow saved order and distinguish the primary from the secondaries', () => {
  const render = section('fn render_bot_team(', 'fn render_chief_tools(');
  assert.match(render, /team\.chief_ids\.iter\(\)\.enumerate\(\)/);
  assert.match(render, /index == 0/);
  assert.match(render, /Primary Chief/);
  assert.match(render, /Secondary Chief/);
  assert.match(render, /★/);
  assert.match(render, /\.aria_label\(label\.clone\(\)\)/);
});

test('only a secondary gets Move to first with an exact owner RPC and no replacement', () => {
  const render = section('fn render_chief_tools(', 'fn team_action(');
  assert.match(render, /if chief \{[\s\S]*if team\.chief_ids\.first\(\) != Some\(&bot\.id\)/);
  const move = render.match(/format!\("move-chief-first-\{\}", bot\.id\)[\s\S]*?json!\(\{([^}]+)\}\)/);
  assert.ok(move, 'Move to first must carry its own payload');
  assert.match(move[0], /"bots\.teams\.setChief"/);
  assert.deepEqual(move[1].split(',').map(field => field.trim()), [
    '"teamId": team.id', '"expectedRevision": team.revision', '"botId": bot.id', '"main": true', '"primary": true',
  ]);
});

test('configured tools-off holds every Chief promotion at draw and click, not the explicit enable', () => {
  assert.match(teams, /!self\.chief_enabled && !self\.chief_ids\.is_empty\(\)/);
  assert.match(teams, /Turning them on applies saved grants/);
  const action = section('fn team_action(', 'fn render_team_history(');
  assert.match(action, /self\.bots\.busy \|\| !self\.can_send_team_action\(method, &params\)/);
  assert.match(action, /if this\.can_send_team_action\(method, &params\) \{\s*this\.bot_write/);
  assert.match(action, /method != "bots\.teams\.setChief"/);
  assert.match(action, /self\.bots\.selected_team\.as_ref\(\) == Some\(&team\.id\)/);
  assert.match(action, /params\["teamId"\]\.as_str\(\) == Some\(team\.id\.as_str\(\)\)/);
  assert.match(action, /params\["expectedRevision"\]\.as_u64\(\) == Some\(team\.revision\)/);
  assert.match(action, /params\["main"\]\.as_bool\(\) == Some\(false\) \|\| !team\.holds_chief_promotions\(\)/);
});

test('native spec shares the ordinary Team steps and checks saved state and held actions', () => {
  const scenario = feature.match(/Scenario: A secondary Chief moves first without changing grants\n[\s\S]*?(?=\n\s*@)/)?.[0];
  assert.ok(scenario, 'missing native Chief-order spec');
  assert.match(scenario, /I create the Bot team "Editorial"/);
  assert.match(scenario, /I add "Editor" to the Bot team/);
  assert.match(scenario, /I appoint "Editor" as the first Chief/);
  assert.match(scenario, /"Move Writer to first" is disabled to a screen reader/);
  assert.match(scenario, /"Add Reviewer as Chief" is disabled to a screen reader/);
  assert.match(scenario, /"Replace Chief with Reviewer" is disabled to a screen reader/);
  assert.match(scenario, /I press "Turn on Chief tools" on the Bot team/);
  assert.match(scenario, /I press "Move Writer to first" on the Bot team/);
  assert.match(scenario, /the saved Chief order is "Writer, Editor, Reader" with the same members and grants/);
  assert.doesNotMatch(scenario, /web runtime|webPanel/i);
});
