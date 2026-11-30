import assert from 'node:assert/strict'
import { test } from 'node:test'
import { memoryChanges } from '../../../src/bots/profile-panel/memory-change-retry.mjs'

for (const mutation of [{ op: 'remove', entryId: 'entry' }, { op: 'restore', changeId: 'change' }]) {
  test(mutation.op + ': transport failure uses the same operation identifier and revision', async () => {
    const requests = []
    let ids = 0
    const change = memoryChanges(async input => {
      requests.push(input)
      if (requests.length === 1) throw new TypeError('Response lost')
      return { revision: 'accepted' }
    }, () => 'operation-' + ++ids)
    const input = { pageContext: 'selected-panel', scope: 'own', expectedRevision: 'first', mutation }
    const first = change(input)
    assert.equal(change({ ...input }), first, 'in-flight repeats share one request')
    await assert.rejects(first, /Response lost/)
    assert.equal((await change(input)).revision, 'accepted')
    assert.deepEqual(requests[0], requests[1])
    assert.equal(ids, 1)
  })
}

test('a definite conflict ends the attempt and changing scopes never reuses an identifier', async () => {
  const requests = []
  let ids = 0
  const change = memoryChanges(async input => {
    requests.push(input)
    if (requests.length < 3) throw Object.assign(new Error('Revision changed'), { status: 409 })
    return { revision: 'accepted' }
  }, () => 'operation-' + ++ids)
  const input = { pageContext: 'selected-panel', scope: 'own', expectedRevision: 'first', mutation: { op: 'remove', entryId: 'entry' } }
  await assert.rejects(change(input), /Revision changed/)
  await assert.rejects(change(input), /Revision changed/)
  await change({ ...input, scope: 'team' })
  assert.deepEqual(requests.map(request => request.operationId), ['operation-1', 'operation-2', 'operation-3'])
})
