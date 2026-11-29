import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMoveTargets, memoryMovePlaces, type MemoryDestination } from '../../../src/bots/memory-move-targets.ts';

const bot = { kind: 'bot', id: 'bot-a' } as const;
const otherBot = { kind: 'bot', id: 'bot-b' } as const;
const group = { kind: 'group', id: 'group-a' } as const;
const team = { kind: 'team', id: 'team-a' } as const;
const places: MemoryDestination[] = [
  { ...team, name: 'Team memory', teamId: team.id, available: true },
  { ...bot, name: 'Writer', teamId: team.id, available: true },
  { ...otherBot, name: 'Editor', teamId: team.id, available: true },
  { ...group, name: 'Newsroom', teamId: team.id, available: true },
  { kind: 'group', id: 'foreign', name: 'Foreign', teamId: 'team-b', available: true },
  { kind: 'bot', id: 'archived', name: 'Archived', teamId: team.id, available: false },
];

test('Bot, Group and Team panels list only other active places in the selected Team', () => {
  assert.deepEqual(memoryMovePlaces(bot, team.id, places).map(row => row.id), [team.id, otherBot.id, group.id]);
  assert.deepEqual(memoryMovePlaces(group, team.id, places).map(row => row.id), [team.id, bot.id, otherBot.id]);
  assert.deepEqual(memoryMovePlaces(team, team.id, places).map(row => row.id), [bot.id, otherBot.id, group.id]);
});

test('a destination selection is bound to its source, lease and listed destination revision', () => {
  const lease = new MemoryMoveTargets();
  const named = memoryMovePlaces(bot, team.id, places);
  const first = lease.list(bot, named, () => 'empty');
  const key = first.find(row => row.name === 'Editor')?.key;
  assert.ok(key);
  assert.deepEqual(lease.list(bot, named, () => 'empty'), first);
  const after = lease.list(bot, named, () => 'changed');
  assert.notEqual(after.find(row => row.name === 'Editor')?.key, key);
  assert.deepEqual(lease.resolve(bot, key, named), { destination: otherBot, revision: 'empty' });
  assert.throws(() => lease.resolve(team, key, named), /destination/);
  assert.throws(() => new MemoryMoveTargets().resolve(bot, key, named), /destination/);
  assert.throws(() => lease.resolve(bot, key, named.filter(row => row.id !== otherBot.id)), /destination/);
  assert.throws(() => lease.resolve(bot, otherBot.id, named), /destination/);
});
