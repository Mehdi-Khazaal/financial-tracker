import type { PlanTargetYear } from '../../../types';
import { paceNote, roomWarning, yearChoiceNote } from './room';

const year = (y: number, remaining: number, over: Partial<PlanTargetYear> = {}): PlanTargetYear => ({
  year: y, limit_estimated: false, remaining: String(remaining), over: '0', deadline: `${y + 1}-04-15`,
  suggested: '300', paydays_left: 8, ...over,
});

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 0, 5, 12) }); });
afterEach(() => { vi.useRealTimers(); });

describe('roomWarning', () => {
  it('is quiet while the amount fits, or there is no limit', () => {
    expect(roomWarning([year(2026, 300)], 300)).toBeNull();
    expect(roomWarning([], 9000)).toBeNull();
  });

  it('says how much is left, that a year is full, or that it is over', () => {
    expect(roomWarning([year(2026, 200)], 300)).toBe('Only $200.00 of room is left for 2026. More would go over the limit.');
    expect(roomWarning([year(2026, 0)], 300)).toBe('2026 is maxed out. More would go over the limit.');
    expect(roomWarning([year(2026, 0, { over: '100' })], 300)).toBe('You are already $100.00 over the 2026 limit.');
  });

  it('uses the year with the most room from January to April 15', () => {
    expect(roomWarning([year(2026, 100), year(2027, 7500)], 300)).toBeNull();
    expect(roomWarning([year(2026, 5000), year(2027, 4000)], 6000)).toMatch(/\$5,000\.00 .* 2026/);
  });
});

describe('paceNote', () => {
  it('says when the limit would be reached before the deadline', () => {
    expect(paceNote([year(2026, 2400)], 300)).toBeNull();
    expect(paceNote([year(2026, 2000)], 300)).toBe('At this amount you reach the 2026 limit after 6 paydays.');
    expect(paceNote([year(2026, 100, { paydays_left: null })], 90)).toBeNull();
    expect(paceNote([], 90)).toBeNull();
  });
});

it('explains the year choice only while two years are open', () => {
  expect(yearChoiceNote([year(2027, 7500)])).toBeNull();
  expect(yearChoiceNote([year(2026, 100), year(2027, 7500)])).toBe('Until Apr 15 it can count for 2026 or 2027. You choose when you add it.');
});
