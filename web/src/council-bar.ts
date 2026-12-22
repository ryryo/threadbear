// A running council's stage bar (protocol threads.md, "A council"), as the
// Mac and the phones draw it: four dots on a line with the stage it's at
// lit, a line per model, the minutes so far, and Finish now and Stop, which
// send `/council finish` and `/council stop` as typing them would. Mike
// picked it on 20 Dec 2026 over a live group chat and a note per stage.

import { msg } from 'gt-react';
import { m } from './i18n/messages.ts';

export type CouncilBar = {
  stage: string;
  startedAt: string;
  round?: number;
  finishing?: boolean;
  canFinish?: boolean;
  models: { name: string; status: string; active?: boolean; out?: boolean }[];
};

export type CouncilPress = 'finish' | 'stop';

const STAGES = [
  ['alone', 'Alone'],
  ['measuring', 'Measuring'],
  ['attacks', 'Attacks'],
  ['chair', 'Chair'],
] as const;

export const FINISH_TIP = msg("Stop what's still working and have the chair decide on what there is so far.");
export const STOP_TIP = msg('End the council now, with no answer.');

export function command(press: CouncilPress): string {
  return press === 'finish' ? '/council finish' : '/council stop';
}

// Each stage's mark, in STAGES order: a stage this page doesn't know lights none.
export function marks(bar: CouncilBar): ('done' | 'now' | 'ahead')[] {
  const at = STAGES.findIndex(([key]) => key === bar.stage);
  return STAGES.map((_, i) => (at < 0 || i > at ? 'ahead' : i === at ? 'now' : 'done'));
}

export function stageLabel(bar: CouncilBar, i: number): string {
  const [key] = STAGES[i]!;
  const label = key === 'alone' ? m(msg('Alone')) : key === 'measuring' ? m(msg('Measuring')) : key === 'attacks' ? m(msg('Attacks')) : m(msg('Chair'));
  return key === 'attacks' && (bar.round ?? 0) >= 3 ? m(msg('Attacks (round {round})'), { round: bar.round }) : label;
}

// "16 min so far".
export function soFar(bar: CouncilBar, now: number): string {
  const start = Date.parse(bar.startedAt);
  if (Number.isNaN(start)) return '';
  const mins = Math.max(1, Math.floor(Math.max(0, now - start) / 60_000));
  return mins < 60 ? (mins === 1 ? m(msg('1 min so far')) : m(msg('{mins} min so far'), { mins })) : m(msg('{hours} h {minutes} min so far'), { hours: Math.floor(mins / 60), minutes: mins % 60 });
}

// What the bar says of a press the runner hasn't shown yet, or of Finish
// now once it has.
export function pendingWords(bar: CouncilBar, pressed?: CouncilPress): string | undefined {
  if (pressed === 'stop') return m(msg('Stopping…'));
  if (pressed === 'finish') return m(msg('Finishing early…'));
  return bar.finishing ? m(msg('Finishing early')) : undefined;
}

// A press stands until the summary shows it took: Finish now once the
// runner says it's finishing, Stop once the council is gone.
export function pressTaken(bar: CouncilBar | undefined, pressed: CouncilPress): boolean {
  return !bar || (pressed === 'finish' && Boolean(bar.finishing));
}
