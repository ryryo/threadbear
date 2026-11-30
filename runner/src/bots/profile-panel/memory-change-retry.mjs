// Keep an uncertain edit tied to the same journal operation until it is
// acknowledged. A definite rejection lets the next user action start afresh.
export function memoryChanges(send, newId = () => crypto.randomUUID()) {
  const pending = new Map()
  return function change({ pageContext, scope, expectedRevision, mutation }) {
    const target = mutation.op === 'remove' ? mutation.entryId : mutation.changeId
    const key = JSON.stringify([pageContext, scope, expectedRevision, mutation.op, target])
    let attempt = pending.get(key)
    if (!attempt) {
      if (pending.size >= 100) return Promise.reject(new Error('Reopen this memory to make another change.'))
      attempt = { operationId: newId() }
      pending.set(key, attempt)
    }
    if (attempt.request) return attempt.request

    attempt.request = Promise.resolve().then(() => send({
      pageContext, scope, expectedRevision, mutation, operationId: attempt.operationId,
    })).then(result => {
      pending.delete(key)
      return result
    }, error => {
      if (error?.status >= 400 && error.status < 500 && error.status !== 408) pending.delete(key)
      throw error
    }).finally(() => { attempt.request = null })
    return attempt.request
  }
}
