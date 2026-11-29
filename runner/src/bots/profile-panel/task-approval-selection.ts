import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ErrorCode, RpcError } from '../../protocol.ts';
import { taskPanelTarget } from './task-view.ts';

const id = z.uuid();
const selectionId = { selectionId: id };
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('select'), target: taskPanelTarget }),
  z.strictObject({ action: z.literal('read'), ...selectionId }),
  z.strictObject({ action: z.literal('inspect'), ...selectionId }),
  z.strictObject({ action: z.literal('open'), ...selectionId, taskId: id }),
  z.strictObject({ action: z.literal('respond'), ...selectionId, taskId: id, executionThreadId: id,
    approvalId: id, decision: z.enum(['allow', 'deny']) }),
  z.strictObject({ action: z.literal('clear'), ...selectionId }),
]);
type Target = z.infer<typeof taskPanelTarget>;
type Response = { taskId: string; threadId: string; approvalId: string; decision: 'allow' | 'deny' };
type Bound = {
  current: () => boolean;
  read: (current: () => boolean) => unknown;
  inspect: (current: () => boolean) => unknown;
  open: (taskId: string, current: () => boolean) => unknown;
  respond: (input: Response, current: () => boolean) => unknown;
};
const unavailable = () => new RpcError(ErrorCode.notAllowed, 'Reopen the Task approvals for this conversation.');

// Native desktop only. These IDs are never exposed through the HTTP lease.
export class TaskApprovalSelections {
  private readonly active = new Map<symbol, { id: string; bound: Bound }>();
  private readonly bind: (target: Target, connected: () => boolean) => Bound;

  constructor(bind: (target: Target, connected: () => boolean) => Bound) {
    this.bind = bind;
  }

  disconnect(owner: symbol) {
    this.active.delete(owner);
  }

  handle(raw: unknown, connected: () => boolean, owner: symbol): unknown {
    if (!connected()) throw unavailable();
    const input = command.safeParse(raw).data;
    if (!input) throw new RpcError(ErrorCode.badParams, 'Choose the current Task approval.');
    if (input.action === 'select') {
      this.disconnect(owner);
      const bound = this.bind(input.target, connected);
      if (!bound.current()) throw unavailable();
      const id = randomUUID();
      this.active.set(owner, { id, bound });
      return { selectionId: id };
    }
    const selected = this.active.get(owner);
    if (!selected || selected.id !== input.selectionId) throw unavailable();
    if (input.action === 'clear') {
      this.disconnect(owner);
      return {};
    }
    const current = () => this.active.get(owner) === selected && connected() && selected.bound.current();
    if (!current()) throw unavailable();
    if (input.action === 'read') return selected.bound.read(current);
    if (input.action === 'inspect') return selected.bound.inspect(current);
    if (input.action === 'open') return selected.bound.open(input.taskId, current);
    return selected.bound.respond({
      taskId: input.taskId, threadId: input.executionThreadId, approvalId: input.approvalId, decision: input.decision,
    }, current);
  }
}
