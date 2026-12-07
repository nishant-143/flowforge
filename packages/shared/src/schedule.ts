import { Cron } from 'croner';
import { z } from 'zod';

/**
 * Schedules are standard 5-field cron ("minute hour day-of-month month day-of-week") evaluated in an
 * IANA time zone. Shared by the API (validation, next fire time) and the editor (live preview), so
 * "what the preview says" and "when it actually fires" are computed by the same code.
 *
 * Why a time zone and not UTC offsets: "every day at 09:00 in Berlin" is 08:00 UTC in winter and
 * 07:00 UTC in summer. A fixed offset would drift by an hour twice a year.
 */

function parse(cron: string, timezone: string): Cron {
  // paused: we only use croner as a calculator; the scheduler loop lives in the worker (Postgres-driven).
  return new Cron(cron, { timezone, paused: true });
}

/** Problems in plain words, or null when the schedule is usable. */
export function scheduleProblem(cron: string, timezone: string): string | null {
  const fields = cron.trim().split(/\s+/);
  // croner also accepts 6/7 fields (seconds, years). Minute precision is the contract: it bounds how often a
  // schedule can fire, and the scheduler polls at a resolution that only needs to be a few seconds.
  if (fields.length !== 5) return 'Use five fields: minute, hour, day of month, month, day of week.';
  if (!isValidTimezone(timezone)) return `"${timezone}" is not a time zone. Use a name such as Europe/Berlin.`;
  try {
    // A pattern that is syntactically fine but can never match (0 0 30 2 * is 30 February) returns null.
    if (!parse(cron, timezone).nextRun(new Date())) return 'This schedule never runs. Check the day and month.';
  } catch (err) {
    return (err as Error).message.replace(/^CronPattern: /, '');
  }
  return null;
}

export function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return timezone.length > 0;
  } catch {
    return false;
  }
}

/**
 * The next `count` fire times STRICTLY after `after`. Daylight saving is handled by croner:
 *   spring forward: a 02:30 schedule fires at 03:00 on the day 02:30 doesn't exist
 *   fall back:      a 01:30 schedule fires once (the first 01:30), not twice
 */
export function nextRuns(cron: string, timezone: string, after: Date, count = 1): Date[] {
  return parse(cron, timezone).nextRuns(count, after);
}

export function nextRun(cron: string, timezone: string, after: Date): Date | null {
  return parse(cron, timezone).nextRun(after);
}

export const ScheduleInputSchema = z
  .object({
    cron: z.string().trim().min(1).max(120),
    timezone: z.string().min(1).max(64),
    enabled: z.boolean().default(true),
  })
  .superRefine((value, ctx) => {
    const problem = scheduleProblem(value.cron, value.timezone);
    if (problem) ctx.addIssue({ code: 'custom', path: [isValidTimezone(value.timezone) ? 'cron' : 'timezone'], message: problem });
  });
export type ScheduleInput = z.infer<typeof ScheduleInputSchema>;
