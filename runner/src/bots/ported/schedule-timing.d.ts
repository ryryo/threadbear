export type BotTiming =
  | Readonly<{ kind: 'every'; everySeconds: number }>
  | Readonly<{ kind: 'daily'; time: string; timeZone: string }>
  | Readonly<{ kind: 'weekly'; time: string; timeZone: string; weekdays: readonly number[] }>;

export type BotOccurrence = Readonly<{ occurrenceAt: string; nextRunAt?: string }>;

/** True only for a canonical UTC ISO timestamp with milliseconds and a year from 0001 to 9999. */
export function isBotRunAt(value: unknown): value is string;

/** Validate new timing and normalize time, zone aliases, and weekday order. Throws for malformed input. */
export function normalizeBotTiming(value: unknown): BotTiming;

/** Validate stored timing. Preserve the stored zone spelling; require normalized time and weekdays. */
export function decodeBotTiming(value: unknown): BotTiming;

/** Compare validated, normalized rules without recalculating or moving a committed UTC target. */
export function sameBotTiming(left: BotTiming, right: BotTiming): boolean;

/** First strictly future UTC slot at creation or a changed rule's acceptance. Undefined on exhaustion. */
export function firstBotRunAt(timing: BotTiming, acceptedAt: number): string | undefined;

/**
 * Return only the latest due slot and the first strictly future one (absent on exhaustion).
 * scheduledAt is the committed earliest unaccepted UTC slot. Throws if acceptedAt (epoch ms)
 * is before it. A caller must persist the decision and fence delivery; this function has no side effects.
 */
export function resolveBotOccurrence(timing: BotTiming, scheduledAt: string, acceptedAt: number): BotOccurrence;
