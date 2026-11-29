import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GroupStore, type Group } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { tmpDir } from '../../helpers/fakes.ts';

test('the native Group list presents saved flags while keeping the roster IDs and archives', () => {
  const root = join(tmpDir(), 'bots');
  const repo = new BotRepository(root, 'runner');
  const { id: admin } = repo.create({ name: 'Editor' });
  const open = () => new GroupStore(root, repo, () => {}, atomicWriteFileSync, () => true);
  const store = open();
  const create = (title: string) => store.create({ title, teamId: repo.workspaceId(), memberIds: [admin],
    adminId: admin, mode: 'admin', ceiling: 'ask' });
  const flag = (group: Group, changes: { pinned: boolean } | { hidden: boolean }) => {
    const result = store.updateSettings(group.id, { expectedRevision: group.revision, operationId: randomUUID(), changes },
      { owner: repo.workspaceIdentity(), assertCurrent: () => true });
    assert.equal(result.status, 'saved');
    return result.group;
  };
  const regular = create('Regular');
  const pinned = flag(create('Pinned'), { pinned: true });
  const hidden = flag(flag(create('Hidden'), { pinned: true }), { hidden: true });
  const archived = create('Archive');
  const archivedAt = '2026-11-27T00:00:00.000Z';
  store.freeze(archived.id, archivedAt, archived.revision);
  const reopened = new Map(open().list().map(group => [group.id, group]));
  assert.equal(reopened.size, 4);
  assert.equal(reopened.get(regular.id)?.pinned, undefined);
  assert.equal(reopened.get(pinned.id)?.pinned, true);
  assert.partialDeepStrictEqual(reopened.get(hidden.id), { id: hidden.id, hidden: true, pinned: true, title: 'Hidden' });
  assert.partialDeepStrictEqual(reopened.get(archived.id), { id: archived.id, archivedAt, title: 'Archive' });

  // The Runner keeps all four rows. The GPUI view, not the RPC, applies the flags.
  const source = readFileSync(new URL('../../../../desktop/gpui/src/bots/groups.rs', import.meta.url), 'utf8');
  assert.match(source, /#\[serde\(default\)\]\s*pinned: bool,\s*#\[serde\(default\)\]\s*hidden: bool,/);
  assert.match(source, /\(!group\.pinned, Reverse\(activity\)\)/);
  assert.match(source, /!group\.hidden \|\| selected == Some\(group\.id\.as_str\(\)\)/);
  assert.match(source, /group\.title\.to_lowercase\(\)\.contains\(query\)/);
  assert.match(source, /roster\.listed_groups\(groups\.selected\.as_deref\(\), query\.as_deref\(\)\)/);
  assert.match(source, /"bots-group-\{id\}"/);
});
