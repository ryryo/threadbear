// Tool approvals and questions waiting on the user, and their answers.
// Part of the Runner (runner.ts), split out on 4 Nov 2026 as a plain move so a
// fork's change to one area doesn't clash with another's. Each method's `this`
// is the Runner; runner.ts puts them on its prototype.
import { isDeepStrictEqual } from 'node:util';
import type { Runner } from '../runner.ts';
import type { RunnerPart } from './part.ts';
import type { ApprovalDecision, EventBody, PermissionMode, PersistedEvent, QueuedAnswers } from '../protocol.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { cutOut } from '../store.ts';
import type { QuestionAnswer, QuestionRequest, ToolApprovalAnswer, ToolApprovalRequest } from '../adapters/types.ts';
import { approvalTitle, type AgentApprovalRequest } from '../threadbear-mcp.ts';
import crypto from 'node:crypto';
import type { PendingApproval, ThreadState } from '../runner.ts';
import { matchAnswers } from './messages.ts';
import { SECRET_TIMEOUT_DEFAULT_MIN, SECRET_TIMEOUT_MAX_MIN, type SecretFiles } from '../secrets.ts';
import { START_CARD, type RequestAnswer } from '../cross-runner.ts';
import { noAppToAllow } from '../app-seen.ts';
import { REMOTE_ALLOW_REFUSED, remoteCardShowsAll } from '../tools.ts';
import { reviewCard, reviewerLeftIt, reviewsCards, type CardForReview, type CardVerdict } from './card-review.ts';
import { cliHears } from '../cli-session.ts';
import { HELPER_REPORT } from '../coordinator-policy.ts';

export type SecretRequest = { label: string; reason: string; placeholder?: string; timeoutMinutes?: number; toolUseId?: string; signal?: AbortSignal };
export type SecretAnswer = ({ status: 'saved' } & SecretFiles) | { status: 'declined' | 'expired'; message?: string };

export const GROUP_TASK_FOLDER_APPROVAL = 'group_task_work_folder';
export const GROUP_TASK_FOLDER_TITLE = 'Review the Group Task working directory on the owning desktop.';
const GROUP_TASK_FOLDER_TIMEOUT_MS = 5 * 60_000;

type GroupTaskFolderApprovalDetails = {
  title: string;
  brief: string;
  cwd: string;
  parentCwd: string;
  // `cwd` is the Group root, or the default destination when not confined.
  groupFolder: { cwd: string; confined: boolean };
  permissionMode: PermissionMode;
};

export type GroupTaskFolderApprovalInput = GroupTaskFolderApprovalDetails & {
  turnId: string;
  signal?: AbortSignal;
  // Server-side checks supplied by the caller, not claims from the tool or UI.
  canPresent: () => boolean;
  // Fence the originating Group call, owner/epoch, folder and permission bound.
  current: () => boolean;
};

export type GroupTaskFolderApprovalKey = { threadId: string; turnId: string; approvalId: string };
export type GroupTaskFolderApprovalAccess = {
  connection: symbol;
  selectionId: string;
  // A live, revocable check for this authenticated native connection and its
  // selection of the exact parent card. A revoked selection stays revoked.
  current: () => boolean;
};

type GroupTaskFolderReceipt = GroupTaskFolderApprovalAccess & { token: string };
type GroupTaskFolderApproval = {
  details: GroupTaskFolderApprovalDetails;
  current: () => boolean;
  receipt?: GroupTaskFolderReceipt;
  accept: (current: () => boolean) => void;
};

// Neither the details nor the read receipt is part of the pending record,
// event, or any of the generic approval projections.
const groupTaskFolderApprovals = new WeakMap<PendingApproval, GroupTaskFolderApproval>();
const folderApprovalUnavailable = () => new RpcError(ErrorCode.notAllowed, 'The Group Task folder approval is unavailable.');

function checked(check: () => boolean): boolean {
  try { return check() === true; }
  catch { return false; } // A failed fence may throw with a local path.
}

function selectedGroupTaskFolderApproval(runner: Runner, key: GroupTaskFolderApprovalKey, access: GroupTaskFolderApprovalAccess) {
  if (typeof access.connection !== 'symbol' || !access.selectionId || !checked(access.current)) throw folderApprovalUnavailable();
  const st = runner.threads.get(key.threadId);
  const pending = st?.rt.approvals.get(key.approvalId);
  const card = pending && groupTaskFolderApprovals.get(pending);
  const pendingHere = () => st?.rt.turn?.turnId === key.turnId && st.rec.status === 'waiting' &&
    st.rec.pendingApprovals.includes(key.approvalId) && st.rt.approvals.get(key.approvalId) === pending;
  if (!st || !pending || !card || !pendingHere() || !card.current() || !pendingHere()) throw folderApprovalUnavailable();
  return { st, pending, card, pendingHere };
}

type RequestedApproval = Extract<PersistedEvent, { type: 'approval.requested' }>;
// Process-local evidence on the exact stored pending object. Only the log
// holds the payload; the fingerprint detects replacement at the same seq.
const wholeToolEvents = new WeakMap<PendingApproval, { seq: number; fingerprint: string; cwd: string; generation: number }>();
const approvalFingerprint = (event: PersistedEvent) => crypto.createHash('sha256').update(JSON.stringify(event)).digest('base64url');

export function readWholeToolApproval(runner: Runner, st: ThreadState, pending: PendingApproval): RequestedApproval | undefined {
  const { rec, rt } = st;
  const witness = wholeToolEvents.get(pending);
  if (!witness || pending.kind !== 'tool' || !pending.main || !pending.itemId || pending.plan || pending.queued ||
      rec.status !== 'waiting' || !rec.pendingApprovals.includes(pending.approvalId) ||
      rt.approvals.get(pending.approvalId) !== pending || rt.deleted || rt.moving || rt.editing ||
      cliHears(rt, witness.generation) !== 'current' || !rt.turn || rt.turn.interruptRequested ||
      rec.cwd !== witness.cwd || cutOut(rec, witness.seq)) return undefined;
  // One exact record, regardless of how much output came in after the ask.
  // A missing / unreadable record doesn't authorize a reconstructed card.
  try {
    const events = runner.store.log(rec.id).read(witness.seq, witness.seq);
    const event = events[0];
    if (events.length !== 1 || event?.type !== 'approval.requested' || event.seq !== witness.seq ||
        event.threadId !== rec.id || event.turnId !== rt.turn.turnId || event.approvalId !== pending.approvalId ||
        event.itemId !== pending.itemId || approvalFingerprint(event) !== witness.fingerprint) return undefined;
    return event;
  } catch {
    return undefined;
  }
}

// Closes a pending card of any kind without an answer: Mike wrote instead,
// the turn ended, the thread went.
// `stopped`: because someone pressed Stop, the one case the agent may be
// told the user stopped it (ToolApprovalAnswer).
export function settleDeclined(p: PendingApproval, decision: 'deny' | 'expired', message?: string, stopped = false): void {
  if (p.kind === 'tool') p.resolve({ decision, message, ...(stopped ? { stopped } : {}) });
  else if (p.kind === 'question') p.resolve({ answers: null, message, ...(stopped ? { stopped } : {}) });
  else if (p.kind === 'request') p.resolve({ status: decision === 'deny' ? 'declined' : 'expired', ...(message ? { message } : {}) });
  else p.resolve({ status: decision === 'deny' ? 'declined' : 'expired', message });
}

// The answers for calls that were queued on the card, or nothing.
function listedAnswers(listed: Set<string> | undefined, answers: QueuedAnswers | undefined): QueuedAnswers | undefined {
  if (!listed || !answers) return undefined;
  const out: QueuedAnswers = {};
  for (const id of listed) if (answers[id] === 'allow' || answers[id] === 'deny') out[id] = answers[id];
  return Object.keys(out).length ? out : undefined;
}

// What Go ahead says to an agent whose plan isn't waiting on a call.
export const PLAN_GO_AHEAD = 'Go ahead with the plan.';

export const approvalsPart = {
  respondApproval(this: Runner, params: {
    threadId: string;
    approvalId: string;
    decision: ApprovalDecision;
    message?: string;
    answers?: Record<string, string>;
    // Answers to the calls queued on the card (docs/protocol/threads.md, "Queued calls").
    queued?: QueuedAnswers;
    // From the phone or another Mac's view of this runner, through the
    // backend (sync.ts), which show only a line of a card's input.
    remote?: boolean;
  }): Record<string, never> {
    const st = this.mustGet(params.threadId);
    const pending = st.rt.approvals.get(params.approvalId);
    if (!pending) throw new RpcError(ErrorCode.badParams, 'That approval is no longer pending.');
    if (groupTaskFolderApprovals.has(pending)) {
      if (params.decision !== 'deny') throw folderApprovalUnavailable();
      this.resolveApproval(st, pending.approvalId, 'deny');
      settleDeclined(pending, 'deny');
      return {};
    }
    if (params.remote && pending.kind === 'tool' && pending.macOnly && (params.decision === 'allow' || params.decision === 'allowAlways')) {
      throw new RpcError(ErrorCode.badParams, `${REMOTE_ALLOW_REFUSED} Deny still works from here.`);
    }
    if (pending.kind === 'secret') {
      // A phone from before secrets draws any card it doesn't know as
      // Allow/Deny: Deny declines, and Allow can't carry a value.
      if (params.decision === 'deny') return this.answerSecret({ threadId: params.threadId, approvalId: params.approvalId, decline: true });
      throw new RpcError(ErrorCode.badParams, 'A secret is answered with secrets.answer: update the Threadbear app, or answer it on the Mac.');
    }
    if (pending.kind === 'request') {
      if (params.decision === 'deny') {
        this.resolveApproval(st, pending.approvalId, 'deny', params.message);
        pending.resolve({ status: 'declined', ...(params.message ? { message: params.message } : {}) });
        return {};
      }
      // Allowed only once the backend says it was started (cross-runner.ts):
      // the main Mac's runner marks it before it answers.
      return pending.check().then((a) => {
        if (st.rt.approvals.get(pending.approvalId) !== pending) return {};
        this.resolveApproval(st, pending.approvalId, a.status === 'started' ? 'allow' : 'deny', a.status === 'started' ? `Started on ${a.runnerName}` : undefined);
        pending.resolve(a);
        return {};
      }) as unknown as Record<string, never>;
    }
    if (pending.kind === 'question') {
      if (params.decision === 'answered') {
        const answers = matchAnswers(pending.questions, params.answers ?? {});
        if (!answers) throw new RpcError(ErrorCode.badParams, 'answers must cover every question');
        this.resolveApproval(st, pending.approvalId, 'answered', params.message);
        pending.resolve({ answers });
      } else if (params.decision === 'deny') {
        this.resolveApproval(st, pending.approvalId, 'deny', params.message);
        pending.resolve({ answers: null, message: params.message });
      } else {
        throw new RpcError(ErrorCode.badParams, 'A question takes "answered" or "deny".');
      }
    } else {
      if (params.decision !== 'allow' && params.decision !== 'allowAlways' && params.decision !== 'deny') {
        throw new RpcError(ErrorCode.badParams, 'An approval takes "allow", "allowAlways" or "deny".');
      }
      this.resolveApproval(st, pending.approvalId, params.decision, params.message);
      // An approved plan goes ahead in the mode resolveApproval just left plan mode for.
      const mode = pending.plan && params.decision !== 'deny' ? st.rec.permissionMode : undefined;
      // Only calls the card listed, and never from a view that didn't show them.
      const queued = params.remote ? undefined : listedAnswers(pending.queued, params.queued);
      pending.resolve({ decision: params.decision, message: params.message, ...(mode ? { mode } : {}), ...(queued ? { queued } : {}) });
    }
    return {};
  },

  // plans.approve (docs/protocol/threads.md, "Plan first"): Go ahead on a plan card.
  // Claude's plan is an ExitPlanMode call waiting on its approval, which
  // this allows. Otherwise (Codex, whose plan ends its turn, or Claude's
  // after a restart dropped the call) the thread leaves plan mode and Mike
  // tells it to go ahead.
  approvePlan(this: Runner, params: { threadId: string; itemId: string }): Record<string, never> {
    const st = this.mustGet(params.threadId);
    const { rec, rt } = st;
    if (!rec.openPlan || rec.openPlan !== params.itemId) throw new RpcError(ErrorCode.badParams, 'That plan is no longer waiting.');
    const call = [...rt.approvals.values()].find((p) => p.kind === 'tool' && p.plan === params.itemId);
    if (call) return this.respondApproval({ threadId: params.threadId, approvalId: call.approvalId, decision: 'allow' });
    const mode = this.leavePlan(st);
    const gen = rt.generation;
    rt.session?.setPermissionMode(mode).catch(() => {
      this.cli(st, { kind: 'leave', gen });
    });
    this.send(params.threadId, PLAN_GO_AHEAD);
    return {};
  },

  // Approving the plan: back to the mode the thread had before plan mode.
  // Returns that mode; the caller tells the CLI.
  leavePlan(this: Runner, st: ThreadState): PermissionMode {
    const { rec, rt } = st;
    const mode = rec.modeBeforePlan && rec.modeBeforePlan !== 'plan' ? rec.modeBeforePlan : 'full';
    if (rec.openPlan) this.emit(st, { type: 'plan.resolved', itemId: rec.openPlan, decision: 'go' }, rt.turn?.turnId);
    delete rec.openPlan;
    delete rec.modeBeforePlan;
    if (rec.permissionMode === 'plan') rec.permissionMode = mode;
    this.markDirty(st);
    return rec.permissionMode;
  },

  // A card for the agent's own call can come just before its turn does, so
  // it gets a turn. A background subagent's (no toolUseId) gets none: it's
  // between the subagent and Mike, whatever the agent is doing. A turn opened
  // for one held Mike's messages back until the CLI next ran one, and ending
  // it cleared the asks of the turn before (docs/protocol/needs-you.md, "A subagent's
  // card").
  turnForRequest(this: Runner, st: ThreadState, gen: number, main = true): boolean {
    const { rt } = st;
    if (cliHears(rt, gen) !== 'current' || this.stopping) return false;
    if (main && !rt.turn) this.openCliTurn(st);
    return true;
  },

  requestApproval(this: Runner, st: ThreadState, gen: number, req: ToolApprovalRequest): Promise<ToolApprovalAnswer> {
    if (!this.turnForRequest(st, gen, Boolean(req.toolUseId))) return Promise.resolve({ decision: 'expired', message: 'The thread is shutting down.' });
    if (st.rec.coordinatorHelperFor) {
      this.coordinators?.recordHelperQuestion(st.rec.id, [{ question: `Approval needed: ${req.title}`, header: 'Approval', options: [], multiSelect: false }]);
      return Promise.resolve({ decision: 'deny', message: HELPER_REPORT });
    }
    // A plan is Mike's to approve, whatever the mode.
    // Codex's file change card names the files but not the change (that
    // comes as edit.diff), so the reviewer couldn't see what it allows.
    if (req.name !== 'ExitPlanMode' && st.rec.provider === 'claude' && reviewsCards(this, st)) {
      const title = approvalTitle(req.name, req.input, (q) => this.findThread(q)) ?? req.title;
      return this.reviewThenCard(st, gen, { name: req.name, title, input: req.wholeInput ?? req.input }, req.signal, () => this.approvalCard(st, req), Boolean(req.toolUseId));
    }
    return this.approvalCard(st, req);
  },

  // An Auto thread's card goes past the reviewer first (runner/card-review.ts):
  // allowed there, the call goes ahead with a note saying so; otherwise
  // `show` puts the card up for Mike, after a note with the reviewer's reason.
  async reviewThenCard(this: Runner, st: ThreadState, gen: number, card: CardForReview, signal: AbortSignal | undefined, show: () => Promise<ToolApprovalAnswer>, main = true): Promise<ToolApprovalAnswer> {
    const { rt } = st;
    // Settled at once by Stop, the turn ending or Mike writing (expireApprovals,
    // send), as a card would be, without waiting for the model.
    // `settled` is kept as well as raced: a verdict ready in the same tick
    // (a card never reviewed) can win the race after a cancel.
    let settled: ToolApprovalAnswer | undefined;
    let resolveCancel!: (a: ToolApprovalAnswer) => void;
    const cancelled = new Promise<ToolApprovalAnswer>((r) => (resolveCancel = r));
    const cancel = (a: ToolApprovalAnswer) => {
      settled ??= a;
      resolveCancel(a);
    };
    const id = crypto.randomUUID();
    const entry: { main: boolean; cancel: typeof cancel; stale?: boolean } = { main, cancel };
    (rt.reviews ??= new Map()).set(id, entry);
    const onAbort = () => cancel({ decision: 'expired', message: 'Cancelled.' });
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    let verdict: CardVerdict;
    try {
      const r = await Promise.race([reviewCard(this, st, card).then((v) => ({ v })), cancelled.then((a) => ({ a }))]);
      if ('a' in r) return r.a;
      if (settled) return settled;
      verdict = r.v;
    } finally {
      rt.reviews?.delete(id);
      signal?.removeEventListener('abort', onAbort);
    }
    if (cliHears(rt, gen) !== 'current' || rt.deleted || this.stopping) return { decision: 'expired', message: 'The thread is shutting down.' };
    // Still on Auto: switched to Ask or Plan meanwhile, it's Mike's card.
    if (verdict.allow && !entry.stale && reviewsCards(this, st)) {
      this.emit(st, { type: 'system.note', text: `Allowed by the reviewer: ${card.title}. ${verdict.why}` }, rt.turn?.turnId);
      return { decision: 'allow' };
    }
    // Switched out of Auto meanwhile, it's an ordinary card.
    const why = verdict.allow || entry.stale || !reviewsCards(this, st) ? undefined : verdict.why;
    if (!why) return show();
    this.emit(st, { type: 'system.note', text: `The reviewer left this one for you: ${why}` }, rt.turn?.turnId);
    // The agent sees only the answer, so without this it guessed why it was
    // asked and told Mike it was Claude's own safety check (20 Nov 2026).
    // Only on Mike's no (a click or writing instead): a card closed without
    // him isn't his to explain.
    const a = await show();
    return a.decision === 'deny' && !a.stopped && !a.noApp ? { ...a, reviewer: reviewerLeftIt(why) } : a;
  },

  // The card itself, for Mike.
  approvalCard(this: Runner, st: ThreadState, req: ToolApprovalRequest): Promise<ToolApprovalAnswer> {
    const approvalId = crypto.randomUUID();
    const body: EventBody = {
      type: 'approval.requested',
      approvalId,
      name: req.name,
      title: approvalTitle(req.name, req.input, (q) => this.findThread(q)) ?? req.title,
      input: req.input,
      options: req.canAlwaysAllow ? ['allow', 'allowAlways', 'deny'] : ['allow', 'deny'],
    };
    if (req.toolUseId) body.itemId = req.toolUseId;
    if (req.reason) body.reason = req.reason;
    const plan = req.name === 'ExitPlanMode' && req.toolUseId && req.toolUseId === st.rec.openPlan ? req.toolUseId : undefined;
    return new Promise((resolve) => {
      // A card offered without "Always allow" never answers with it, even
      // if a client sends it: it would save a rule Mike was never offered.
      const answer = req.canAlwaysAllow ? resolve : (a: ToolApprovalAnswer) => resolve(a.decision === 'allowAlways' ? { ...a, decision: 'allow' } : a);
      const macOnly = !remoteCardShowsAll(req.name, req.input, st.rec.cwd, req.title);
      // Not a plan: its card is also where a plan is read and sent back to
      // be revised, which the phone and other Macs can do.
      if (macOnly && req.name !== 'ExitPlanMode' && this.appCanAllow && !this.appCanAllow()) return resolve(this.refuseNoApp(st, String(body.title)));
      const queued = req.toolUseId && req.queued?.length ? new Set(req.queued.map((c) => c.itemId)) : undefined;
      const pending: PendingApproval = { approvalId, kind: 'tool', title: String(body.title), main: Boolean(req.toolUseId), ...(plan ? { plan } : {}), ...(macOnly ? { macOnly } : {}), ...(req.toolUseId ? { itemId: req.toolUseId } : {}), ...(queued ? { queued } : {}), ...(req.fullAllows && !plan ? { fullAllows: true } : {}), resolve: answer };
      const { cwd } = st.rec;
      const { generation } = st.rt;
      // The ordinary card input can have been reduced by its adapter. Native
      // Task actions need affirmative evidence that nothing was lost.
      const whole = st.rec.botLink?.taskId && req.toolUseId && !plan && !queued &&
        req.wholeInput && isDeepStrictEqual(req.wholeInput, req.input);
      const event = this.addApproval(st, pending, body, req.signal);
      if (whole && st.rt.approvals.get(approvalId) === pending) {
        wholeToolEvents.set(pending, { seq: event.seq, fingerprint: approvalFingerprint(event), cwd, generation });
      }
      if (queued) this.emit(st, { type: 'approval.queued', approvalId, calls: req.queued! }, st.rt.turn?.turnId);
    });
  },

  // A threadbear tool's own card, for a call that would raise access from a
  // thread not in full mode (threadbear-mcp.ts, "Raising access"). Never
  // "Always allow". The agent's CLI waits on the call, so a message from
  // Mike declines it, as with a question.
  requestAgentApproval(this: Runner, threadId: string, req: AgentApprovalRequest): Promise<ToolApprovalAnswer> {
    const st = this.mustGet(threadId);
    if (!this.turnForRequest(st, st.rt.generation)) return Promise.resolve({ decision: 'expired', message: 'The thread is not running a turn.' });
    if (st.rec.coordinatorHelperFor) {
      this.coordinators?.recordHelperQuestion(st.rec.id, [{ question: `Approval needed: ${req.title}`, header: 'Approval', options: [], multiSelect: false }]);
      return Promise.resolve({ decision: 'deny', message: HELPER_REPORT });
    }
    if (!req.noReview && reviewsCards(this, st)) return this.reviewThenCard(st, st.rt.generation, req, req.signal, () => this.agentApprovalCard(st, req));
    return this.agentApprovalCard(st, req);
  },

  agentApprovalCard(this: Runner, st: ThreadState, req: AgentApprovalRequest): Promise<ToolApprovalAnswer> {
    // Only the app connected straight to this runner can allow one.
    if (this.appCanAllow && !this.appCanAllow()) return Promise.resolve(this.refuseNoApp(st, req.title));
    const approvalId = crypto.randomUUID();
    // The title is why it asks; the Mac card's heading is only "Use <tool>?",
    // so it goes in the reason line too (David, 9 Nov 2026).
    const body: EventBody = { type: 'approval.requested', approvalId, name: req.name, title: req.title, input: req.input, options: ['allow', 'deny'], reason: req.title };
    return new Promise((resolve) => {
      const answer = (a: ToolApprovalAnswer) => resolve(a.decision === 'allowAlways' ? { ...a, decision: 'allow' } : a);
      this.addApproval(st, { approvalId, kind: 'tool', main: true, macOnly: true, resolve: answer }, body, req.signal ?? new AbortController().signal);
    });
  },

  async requestGroupTaskFolderApproval(this: Runner, threadId: string, req: GroupTaskFolderApprovalInput): Promise<ToolApprovalAnswer> {
    const st = this.threads.get(threadId);
    const turn = st?.rt.turn;
    if (!st || !turn) return { decision: 'expired' };
    const { rec, rt } = st;
    const { cwd, title, brief, parentCwd, groupFolder, permissionMode, turnId, signal, canPresent, current: condition } = req;
    const parent = rec.cwd;
    const generation = rt.generation;
    const deadline = this.clock.now() + GROUP_TASK_FOLDER_TIMEOUT_MS;
    const live = () => !signal?.aborted && !this.stopping && !this.draining && !this.refusing &&
      this.threads.get(threadId) === st && st.rec === rec && st.rt === rt && !rec.coordinatorHelperFor &&
      !rt.deleted && !rt.moving && !rt.editing && cliHears(rt, generation) === 'current' &&
      rt.turn === turn && turn.turnId === turnId && !turn.local && !turn.interruptRequested &&
      rec.cwd === parent && this.clock.now() < deadline;
    const current = () => live() && checked(condition) && live();
    if (!current()) return { decision: 'expired' };
    if (!checked(canPresent)) return { decision: 'deny', noApp: true };
    if (!current()) return { decision: 'expired' };
    if (![title, brief, cwd, parentCwd, groupFolder.cwd].every(s => typeof s === 'string' && s.length > 0 && s.isWellFormed())) {
      return { decision: 'deny' };
    }
    const details = { title, brief, cwd, parentCwd, groupFolder: { cwd: groupFolder.cwd, confined: groupFolder.confined }, permissionMode };
    const approvalId = crypto.randomUUID();
    const body: EventBody = { type: 'approval.requested', name: GROUP_TASK_FOLDER_APPROVAL,
      title: GROUP_TASK_FOLDER_TITLE, approvalId, input: {}, options: ['deny'] };
    const result = await new Promise<ToolApprovalAnswer | (() => boolean)>((resolve) => {
      const expire = () => this.expireApproval(st, approvalId, 'The approval expired.');
      const timer = this.clock.setTimeout(expire, deadline - this.clock.now());
      const finish = (result: ToolApprovalAnswer | (() => boolean)) => {
        timer.cancel();
        signal?.removeEventListener('abort', expire);
        groupTaskFolderApprovals.delete(pending);
        resolve(result);
      };
      const pending: PendingApproval = {
        approvalId, kind: 'tool', main: true, macOnly: true, title: GROUP_TASK_FOLDER_TITLE,
        // Generic settlement, including writing instead and Stop, can only
        // stop the call. Only the receipt path below has access to `accept`.
        resolve: a => finish({ decision: a.decision === 'deny' ? 'deny' : 'expired' }),
      };
      signal?.addEventListener('abort', expire, { once: true });
      groupTaskFolderApprovals.set(pending, { details, current, accept: finish });
      // Own the abort listener so it can be removed when the card settles.
      this.addApproval(st, pending, body, new AbortController().signal);
      if (signal?.aborted) expire();
    });
    // The response settles the card, not the Group operation. Check the same
    // live fence as the waiting tool resumes, not just at the click.
    return typeof result === 'function' ? { decision: result() ? 'allow' : 'expired' } : result;
  },

  readGroupTaskFolderApproval(this: Runner, key: GroupTaskFolderApprovalKey, access: GroupTaskFolderApprovalAccess): {
    details: GroupTaskFolderApprovalDetails; receipt: string;
  } {
    const { card } = selectedGroupTaskFolderApproval(this, key, access);
    const token = crypto.randomUUID();
    const { connection, selectionId, current } = access;
    card.receipt = { token, connection, selectionId, current };
    return { details: structuredClone(card.details), receipt: token };
  },

  respondGroupTaskFolderApproval(this: Runner, params: GroupTaskFolderApprovalKey & { decision: 'allow' | 'deny'; receipt?: string }, access: GroupTaskFolderApprovalAccess): Record<string, never> {
    const { st, pending, card, pendingHere } = selectedGroupTaskFolderApproval(this, params, access);
    if (params.decision === 'deny') {
      this.resolveApproval(st, pending.approvalId, 'deny');
      settleDeclined(pending, 'deny');
      return {};
    }
    const receipt = card.receipt;
    if (params.decision !== 'allow' || !receipt || params.receipt !== receipt.token ||
        access.connection !== receipt.connection || access.selectionId !== receipt.selectionId) throw folderApprovalUnavailable();
    const current = () => checked(access.current) && checked(receipt.current) && card.current();
    if (!current() || !pendingHere() || card.receipt !== receipt) throw folderApprovalUnavailable();
    delete card.receipt;
    this.resolveApproval(st, pending.approvalId, 'allow');
    card.accept(current);
    return {};
  },

  // A card only this runner's own app could allow, on a runner with none
  // (app-seen.ts): not put up, as it could only ever be denied. A note in
  // the thread says so, and the agent is told what to do instead.
  refuseNoApp(this: Runner, st: ThreadState, title: string): ToolApprovalAnswer {
    this.emit(st, { type: 'system.note', text: `Not asked: ${title}. Only a Threadbear app connected straight to ${this.ownName ?? 'this runner'} could allow it, and none has connected lately, so the agent was told to do it another way.` }, st.rt.turn?.turnId);
    return { decision: 'deny', noApp: true, message: noAppToAllow(title.replace(/[.\s]+$/, ''), this.ownName) };
  },

  requestQuestion(this: Runner, st: ThreadState, gen: number, req: QuestionRequest): Promise<QuestionAnswer> {
    if (!this.turnForRequest(st, gen, Boolean(req.toolUseId))) return Promise.resolve({ answers: null, message: 'Threadbear closed this question before the user saw it: the thread is shutting down.' });
    if (st.rec.coordinatorHelperFor) {
      this.coordinators?.recordHelperQuestion(st.rec.id, req.questions);
      return Promise.resolve({ answers: null, message: HELPER_REPORT });
    }
    const approvalId = crypto.randomUUID();
    const body: EventBody = { type: 'question.requested', approvalId, questions: req.questions };
    if (req.toolUseId) body.itemId = req.toolUseId;
    return new Promise((resolve) => {
      this.addApproval(st, { approvalId, kind: 'question', title: req.questions[0]?.question ?? 'A question', main: Boolean(req.toolUseId), questions: req.questions, resolve }, body, req.signal);
    });
  },

  // ask_secret (docs/protocol/threads.md, "Secrets"): a card that waits for Mike to
  // type a secret on the Mac or the phone. Resolves with the file's paths,
  // or declined or expired; never with the value.
  requestSecret(this: Runner, threadId: string, req: SecretRequest): Promise<SecretAnswer> {
    const st = this.mustGet(threadId);
    if (!this.turnForRequest(st, st.rt.generation)) return Promise.resolve({ status: 'expired', message: 'The thread is not running a turn.' });
    if (st.rec.coordinatorHelperFor) return Promise.resolve({ status: 'declined', message: HELPER_REPORT });
    const approvalId = crypto.randomUUID();
    const body: EventBody = { type: 'secret.requested', approvalId, label: req.label, reason: req.reason };
    if (req.placeholder) body.placeholder = req.placeholder;
    if (req.toolUseId) body.itemId = req.toolUseId;
    const minutes = Math.min(Math.max(req.timeoutMinutes ?? SECRET_TIMEOUT_DEFAULT_MIN, 1), SECRET_TIMEOUT_MAX_MIN);
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => this.expireApproval(st, approvalId, 'No answer in time.'), minutes * 60_000);
      const done = (a: SecretAnswer) => {
        timer.cancel();
        resolve(a);
      };
      // The agent's own call: a message from Mike declines it, as with a question.
      this.addApproval(st, { approvalId, kind: 'secret', main: true, resolve: done }, body, req.signal ?? new AbortController().signal);
    });
  },

  // create_thread asking another runner (cross-runner.ts): a card that waits
  // for the main Mac to start the thread, or for Mike to say no.
  requestCard(this: Runner, threadId: string, c: { approvalId: string; title: string; input: Record<string, unknown>; minutes: number; check: () => Promise<RequestAnswer> }): Promise<RequestAnswer> {
    const st = this.mustGet(threadId);
    if (!this.turnForRequest(st, st.rt.generation)) return Promise.resolve({ status: 'expired', message: 'The thread is not running a turn.' });
    if (st.rec.coordinatorHelperFor) return Promise.resolve({ status: 'declined', message: HELPER_REPORT });
    const body: EventBody = { type: 'approval.requested', approvalId: c.approvalId, name: START_CARD, title: c.title, input: c.input, options: ['allow', 'deny'] };
    return new Promise((resolve) => {
      const timer = this.clock.setTimeout(() => this.expireApproval(st, c.approvalId, 'No answer in time.'), c.minutes * 60_000);
      const done = (a: RequestAnswer) => {
        timer.cancel();
        resolve(a);
      };
      this.addApproval(st, { approvalId: c.approvalId, kind: 'request', main: true, check: c.check, resolve: done }, body, new AbortController().signal);
    });
  },

  // secrets.answer: Mike typed it (or declined) on a Mac, or the phone's
  // sealed answer was opened (sync.ts). The file is written before the card
  // closes, so a failed write leaves it open with the error.
  answerSecret(this: Runner, params: { threadId: string; approvalId: string; secret?: string; decline?: boolean }): Record<string, never> {
    const st = this.mustGet(params.threadId);
    const pending = st.rt.approvals.get(params.approvalId);
    if (!pending) throw new RpcError(ErrorCode.badParams, 'That request is no longer waiting.');
    if (pending.kind !== 'secret') throw new RpcError(ErrorCode.badParams, 'That card is not asking for a secret.');
    if (params.decline) {
      this.resolveApproval(st, pending.approvalId, 'deny');
      pending.resolve({ status: 'declined' });
      return {};
    }
    const value = typeof params.secret === 'string' ? params.secret.trim() : '';
    if (!value) throw new RpcError(ErrorCode.badParams, 'Type the secret, or decline.');
    let files: SecretFiles;
    try {
      files = this.secrets.write(value);
    } catch (e) {
      // The error's code only: an fs message can't hold the value, but say
      // as little as possible anyway.
      throw new RpcError(ErrorCode.other, `Couldn't save it (${(e as NodeJS.ErrnoException).code ?? 'error'}).`);
    }
    this.resolveApproval(st, pending.approvalId, 'answered');
    pending.resolve({ status: 'saved', ...files });
    return {};
  },

  addApproval(this: Runner, st: ThreadState, pending: PendingApproval, body: EventBody, signal: AbortSignal): PersistedEvent {
    const { rec, rt } = st;
    rt.approvals.set(pending.approvalId, pending);
    rec.pendingApprovals.push(pending.approvalId);
    // Before the event: sync reads the status as the event goes by, and takes
    // the card off the phone's row if the thread looks idle (Codex review).
    rec.status = 'waiting';
    const event = this.emit(st, body, rt.turn?.turnId);
    // A subagent's card with no turn running: not finished for anything
    // waiting on this thread, and it just did something.
    delete rec.finished;
    rec.lastActivityAt = this.isoNow();
    rt.idleTimer?.cancel();
    rt.idleTimer = undefined;
    this.markDirty(st);
    signal.addEventListener('abort', () => this.expireApproval(st, pending.approvalId, 'Cancelled.'), { once: true });
    // Cancelled before the card went up: no abort is coming to close it.
    if (signal.aborted) this.expireApproval(st, pending.approvalId, 'Cancelled.');
    return event;
  },

  resolveApproval(this: Runner, st: ThreadState, approvalId: string, decision: ApprovalDecision, message?: string): void {
    const { rec, rt } = st;
    const pending = rt.approvals.get(approvalId);
    rt.approvals.delete(approvalId);
    rec.pendingApprovals = rec.pendingApprovals.filter((x) => x !== approvalId);
    const body: EventBody = { type: 'approval.resolved', approvalId, decision };
    if (message && !(pending && groupTaskFolderApprovals.has(pending))) body.message = message;
    this.emit(st, body, rt.turn?.turnId);
    // A plan's approval, however it was answered (the card, Return in the
    // composer, the phone): allowed, it goes ahead; declined, it goes back
    // for another go. Expired (a restart, Stop) leaves the plan waiting, and
    // Go ahead then sends it on in words.
    if (pending?.kind === 'tool' && pending.plan && pending.plan === rec.openPlan) {
      if (decision === 'allow' || decision === 'allowAlways') this.leavePlan(st);
      else if (decision === 'deny') {
        this.emit(st, { type: 'plan.resolved', itemId: pending.plan, decision: 'revise' }, rt.turn?.turnId);
        delete rec.openPlan;
      }
    }
    if (rec.status === 'waiting' && rt.approvals.size === 0) rec.status = rt.turn ? 'running' : 'idle';
    this.markDirty(st);
    // The last card of a thread with no turn and nothing left running: its
    // idle countdown (or a release that waited on the card) starts now, as
    // nothing else would start it. With background work it starts when that
    // ends, and scheduleIdle mustn't release the CLI under a subagent Mike
    // has just allowed.
    if (!rt.turn && rt.approvals.size === 0 && rt.tasks.length === 0) this.scheduleIdle(st);
  },

  expireApproval(this: Runner, st: ThreadState, approvalId: string, message: string, stopped = false): void {
    const pending = st.rt.approvals.get(approvalId);
    if (!pending) return;
    this.resolveApproval(st, approvalId, 'expired', message);
    settleDeclined(pending, 'expired', message, stopped);
  },

  expireApprovals(this: Runner, st: ThreadState, message: string, opts: { stopped?: boolean; mainOnly?: boolean } = {}): void {
    for (const [id, pending] of [...st.rt.approvals]) {
      if (opts.mainOnly && !pending.main) continue;
      this.expireApproval(st, id, message, opts.stopped);
    }
    for (const r of [...(st.rt.reviews?.values() ?? [])]) {
      if (opts.mainOnly && !r.main) continue;
      r.cancel({ decision: 'expired', message, ...(opts.stopped ? { stopped: true } : {}) });
    }
  },

  // What the thread's agent should hear at end_turn: subagents of its that
  // are parked on a card, not working (threadbear-mcp.ts, end_turn).
  openSubagentCards(this: Runner, threadId: string): string[] {
    const st = this.threads.get(threadId);
    if (!st) return [];
    return [...st.rt.approvals.values()].flatMap((p) => (p.main || !('title' in p) || !p.title ? [] : [p.title]));
  },
};

export type ApprovalsPart = RunnerPart<typeof approvalsPart>;
