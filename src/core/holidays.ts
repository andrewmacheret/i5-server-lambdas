import type { DayKey } from './models.ts';
import { addDays, dayKey, validDay, weekday } from './seattle.ts';

// The big holidays when WSDOT has run the lanes on the weekend schedule in past years.
// It posts a notice when it does, usually a few days ahead, but some years it posted late or
// not at all. So when one of these days is 2 days away and there's still no notice, the page
// warns that the hours might change. Smaller holidays like Veterans Day and Presidents Day ran
// the normal schedule in every saved copy of the page, so they're left out.

const MONDAY = 1;
const THURSDAY = 4;

function nth(n: number, wd: number, month: number, year: number): DayKey {
  let count = 0;
  for (let d = 1; d <= 31; d++) {
    const key = validDay(year, month, d);
    if (key && weekday(key) === wd && ++count === n) return key;
  }
  return dayKey(year, month, 1);
}

function last(wd: number, month: number, year: number): DayKey {
  for (let d = 31; d >= 1; d--) {
    const key = validDay(year, month, d);
    if (key && weekday(key) === wd) return key;
  }
  return dayKey(year, month, 1);
}

/** Saturday holidays move to Friday, Sunday ones to Monday */
function observed(day: DayKey): DayKey {
  const wd = weekday(day);
  return wd === 6 ? addDays(day, -1) : wd === 0 ? addDays(day, 1) : day;
}

export interface Holiday {
  name: string;
  /** Weekdays that might run differently, in order */
  days: DayKey[];
}

export function holidays(year: number): Holiday[] {
  const thanksgiving = nth(4, THURSDAY, 11, year);
  return [
    { name: "New Year's Day", days: [observed(dayKey(year, 1, 1))] },
    { name: 'Martin Luther King Jr. Day', days: [nth(3, MONDAY, 1, year)] },
    { name: 'Memorial Day', days: [last(MONDAY, 5, year)] },
    { name: 'Independence Day', days: [observed(dayKey(year, 7, 4))] },
    { name: 'Labor Day', days: [nth(1, MONDAY, 9, year)] },
    { name: 'Thanksgiving', days: [thanksgiving, addDays(thanksgiving, 1)] },
    { name: 'Christmas', days: [observed(dayKey(year, 12, 25))] },
  ];
}

/** Holidays with a day from `from` to `to`, including both */
export function holidaysBetween(from: DayKey, to: DayKey): Holiday[] {
  // New Year's Day on a Saturday is observed the Friday before, in the year before
  const years: number[] = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)) + 1; y++) years.push(y);
  return years
    .flatMap(holidays)
    .filter((h) => h.days.some((d) => d >= from && d <= to))
    .filter((h, i, all) => all.findIndex((o) => o.days[0] === h.days[0]) === i);
}
