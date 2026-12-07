import { describe, expect, it } from 'vitest';
import { CredentialInputSchema, nextRuns, ScheduleInputSchema, scheduleProblem } from '../src/index.js';

const iso = (dates: Date[]) => dates.map((d) => d.toISOString());

describe('schedules', () => {
  it('evaluates cron in the schedule time zone (09:00 Kolkata is 03:30 UTC)', () => {
    expect(iso(nextRuns('0 9 * * 1-5', 'Asia/Kolkata', new Date('2027-01-01T00:00:00Z'), 2))).toEqual([
      '2027-01-01T03:30:00.000Z', // Friday
      '2027-01-04T03:30:00.000Z', // Monday: the weekend is skipped
    ]);
  });

  it('follows daylight saving: 09:00 Berlin is 08:00 UTC in winter and 07:00 UTC in summer', () => {
    const [winter] = nextRuns('0 9 * * *', 'Europe/Berlin', new Date('2027-01-10T00:00:00Z'));
    const [summer] = nextRuns('0 9 * * *', 'Europe/Berlin', new Date('2027-07-10T00:00:00Z'));
    expect(winter!.toISOString()).toBe('2027-01-10T08:00:00.000Z');
    expect(summer!.toISOString()).toBe('2027-07-10T07:00:00.000Z');
  });

  it('spring forward: a time that does not exist that day still fires once (at 03:00)', () => {
    // 28 March 2027: Berlin clocks jump from 02:00 to 03:00, so 02:30 never happens.
    expect(iso(nextRuns('30 2 * * *', 'Europe/Berlin', new Date('2027-03-27T12:00:00Z'), 2))).toEqual([
      '2027-03-28T01:00:00.000Z', // 03:00 CEST
      '2027-03-29T00:30:00.000Z', // 02:30 CEST
    ]);
  });

  it('fall back: a time that happens twice fires once', () => {
    // 7 Nov 2027: New York clocks go from 02:00 back to 01:00, so 01:30 happens twice.
    expect(iso(nextRuns('30 1 * * *', 'America/New_York', new Date('2027-11-06T12:00:00Z'), 2))).toEqual([
      '2027-11-07T05:30:00.000Z',
      '2027-11-08T06:30:00.000Z',
    ]);
  });

  it('is strictly after the given time, so a fire time never repeats', () => {
    expect(iso(nextRuns('0 * * * *', 'UTC', new Date('2027-01-01T10:00:00Z')))).toEqual(['2027-01-01T11:00:00.000Z']);
  });

  it('explains problems in plain words', () => {
    expect(scheduleProblem('*/5 * * * *', 'UTC')).toBeNull();
    expect(scheduleProblem('*/10 * * * * *', 'UTC')).toMatch(/five fields/);
    expect(scheduleProblem('61 * * * *', 'UTC')).toMatch(/minute/);
    expect(scheduleProblem('0 0 30 2 *', 'UTC')).toMatch(/never runs/);
    expect(scheduleProblem('0 9 * * *', 'Mars/Olympus')).toMatch(/not a time zone/);
  });

  it('puts the issue on the field that is wrong', () => {
    const bad = ScheduleInputSchema.safeParse({ cron: '0 9 * * *', timezone: 'Nowhere/Here' });
    expect(bad.success || bad.error.issues[0]!.path).toEqual(['timezone']);
    const ok = ScheduleInputSchema.parse({ cron: '  0 9 * * *  ', timezone: 'UTC' });
    expect(ok).toEqual({ cron: '0 9 * * *', timezone: 'UTC', enabled: true });
  });
});

describe('credential input', () => {
  it('accepts the three shapes', () => {
    expect(CredentialInputSchema.safeParse({ type: 'bearer', name: 'GitHub', token: 't' }).success).toBe(true);
    expect(CredentialInputSchema.safeParse({ type: 'header', name: 'Shop', headerName: 'X-API-Key', value: 'v' }).success).toBe(true);
    expect(CredentialInputSchema.safeParse({ type: 'basic', name: 'Legacy', username: 'u', password: 'p' }).success).toBe(true);
  });

  it('refuses header names that could inject headers or override transport headers', () => {
    for (const headerName of ['X-Key\r\nX-Evil: 1', 'X Key', 'Host', 'content-length']) {
      expect(CredentialInputSchema.safeParse({ type: 'header', name: 'n', headerName, value: 'v' }).success, headerName).toBe(false);
    }
  });

  it('refuses a colon in a basic-auth username (it would split the pair differently)', () => {
    expect(CredentialInputSchema.safeParse({ type: 'basic', name: 'n', username: 'a:b', password: 'p' }).success).toBe(false);
  });
});
