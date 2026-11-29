// The recipient's user.message is the durable correlation. A turn ID
// alone is insufficient when one turn took several steered inputs.
import type { PersistedEvent } from '../protocol.ts';

type UserMessage = Extract<PersistedEvent, { type: 'user.message' }>;
type ExactInput = {
  authentic: (event: UserMessage) => boolean;
  excluded: (seq: number) => boolean;
};

export type InputEvidence =
  | { kind: 'queued'; turnId: string }
  | { kind: 'running'; turnId: string }
  | { kind: 'complete'; turnId: string; seq: number; text: string }
  | { kind: 'failed'; turnId: string; seq: number; message: string }
  | { kind: 'missing' }
  | { kind: 'unknown' }
  | { kind: 'blocked' }
  | { kind: 'waiting' };

export function requestEvidence(events: readonly PersistedEvent[], requestId: string, liveTurnId?: string, childIds: ReadonlySet<string> = new Set(), taskIds: ReadonlySet<string> = new Set(), exact?: ExactInput): InputEvidence {
  const accepts = (event: PersistedEvent): event is UserMessage => event.type === 'user.message' &&
    event.botInput?.request?.id === requestId && event.botInput.request.role === 'request';
  const accepted = events.findLast(accepts);
  if (!accepted) return { kind: 'missing' };
  // Runner persists a steer before the CLI acknowledges it. The ordinary
  // completion names the shared Runner turn, not which input it answered.
  // Use the raw log here: cutting another input out must not make a shared
  // turn appear to belong to a single request.
  const authentic = (event: UserMessage) => exact?.authentic(event) && !exact.excluded(event.seq) &&
    event.turnId !== undefined && event.turnId === event.botInput?.id && !event.sentAs &&
    !events.some(other => other !== event && other.type === 'user.message' && other.turnId === event.turnId);
  if (exact && (!authentic(accepted) || events.find(accepts) !== accepted)) return { kind: 'unknown' };
  const continues = (event: PersistedEvent): event is UserMessage => event.type === 'user.message' && event.seq > accepted.seq &&
    ((event.botInput?.request?.role === 'result' && childIds.has(event.botInput.request.id)) ||
     (event.botInput?.task?.role === 'result' && taskIds.has(event.botInput.task.id)));
  const continuation = childIds.size || taskIds.size ? events.findLast(continues) : undefined;
  if (exact && continuation) {
    const receipts = events.filter(continues);
    if (receipts.length !== childIds.size + taskIds.size || receipts.some(event => !authentic(event)) ||
        new Set(receipts.map(event => event.botInput?.id)).size !== receipts.length) return { kind: 'waiting' };
  }
  const input = continuation ?? accepted;
  const turnId = input.turnId;
  if (!turnId) return { kind: 'unknown' };
  if ((childIds.size || taskIds.size) && !continuation) return { kind: 'waiting' };
  const completes = (event: PersistedEvent): event is Extract<PersistedEvent, { type: 'turn.completed' }> =>
    event.type === 'turn.completed' && event.turnId === turnId && event.seq > input.seq;
  const completed = exact ? events.find(completes) : events.findLast(completes);
  if (!completed) return liveTurnId === turnId ? { kind: 'running', turnId } : { kind: 'unknown' };
  if (exact && (exact.excluded(completed.seq) ||
      (completed.botInputDelivery && completed.botInputDelivery !== 'acknowledged'))) return { kind: 'unknown' };
  if (completed.outcome !== 'completed') {
    const message = completed.error?.slice(0, 1_000).toWellFormed() || 'The recipient turn stopped before completing.';
    return { kind: 'failed', turnId, seq: completed.seq, message };
  }
  if (completed.needs === 'you') return { kind: 'running', turnId };
  const output = events.filter(event => event.type === 'assistant.text' && event.turnId === turnId &&
    event.seq > input.seq && event.seq < completed.seq && !event.narration && !event.summary && event.text.trim());
  const answer = output.findLast(event => event.type === 'assistant.text' && event.final) ?? output.at(-1);
  if (answer?.type !== 'assistant.text') {
    return { kind: 'failed', turnId, seq: completed.seq, message: 'The recipient did not provide a recorded reply.' };
  }
  if (exact?.excluded(answer.seq)) return { kind: 'unknown' };
  return { kind: 'complete', turnId, seq: answer.seq, text: answer.text };
}
