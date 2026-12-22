import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { localDateStr } from '../utils/date';

/** Just past the next local midnight. Built from calendar parts, so a 23- or 25-hour day is right too. */
const msToMidnight = (now: Date): number =>
  new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1).getTime() - now.getTime();

/**
 * Now, as a `Date` that only changes when the day does.
 *
 * A page left open overnight, or an installed app brought back the next
 * morning, used to keep showing yesterday. The value moves at local midnight,
 * and when the page is seen again, because a phone pauses timers while the app
 * is in the background. Within a day it is the same object, so memos hold.
 */
export function useToday(): Date {
  const [today, setToday] = useState(() => new Date());

  useEffect(() => {
    let timer: number | undefined;
    const check = () => {
      const now = new Date();
      setToday(current => (localDateStr(current) === localDateStr(now) ? current : now));
      window.clearTimeout(timer);
      timer = window.setTimeout(check, msToMidnight(now));
    };
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    check();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', check);
    };
  }, []);

  return today;
}

/** Today as `YYYY-MM-DD`, kept current the same way. */
export const useTodayKey = (): string => localDateStr(useToday());

/**
 * State for a date field that starts on today, and moves on with the day while
 * it has not been changed to something else.
 */
export function useDateField(): [string, Dispatch<SetStateAction<string>>] {
  const today = useTodayKey();
  const shown = useRef(today);
  const [date, setDate] = useState(today);
  useEffect(() => {
    const before = shown.current;
    if (before === today) return;
    shown.current = today;
    setDate(current => (current === before ? today : current));
  }, [today]);
  return [date, setDate];
}
