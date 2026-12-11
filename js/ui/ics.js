// iCalendar for the plan — used by the one-off export and by the TickTick/calendar subscription sync.
import { flattenSteps } from '../engine/workout-utils.js';
import { stepValue } from './format.js';
import { addDays } from '../core/dates.js';

// RFC 5545 §3.1: lines over 75 octets must be folded (CRLF + space); strict readers reject long lines.
const fold = (line) => {
  const enc = new TextEncoder(); const out = []; let cur = '', n = 0;
  for (const ch of line) { const b = enc.encode(ch).length; if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ''; n = 0; } cur += ch; n += b; }
  out.push(cur); return out.join('\r\n ');
};
const escIcs = (s) => String(s || '').replace(/[\\,;]/g, (m) => '\\' + m).replace(/\n/g, '\\n');

/**
 * plan, workouts, today → .ics text.
 * pastDays: also include runs from the last N days (completed ones marked ✓) so the subscribed
 * calendar shows what you actually did. `now` (Date) stamps events so subscribers see changes.
 */
export function buildIcs({ plan, workouts, today, pastDays = 0, now = new Date(), alarms = true, name = 'Stride' }) {
  const tod = plan?.inputs?.availability?.timeOfDay || 'morning';
  const hour = tod === 'morning' ? '063000' : tod === 'afternoon' ? '123000' : '173000';
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const from = addDays(today, -pastDays);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Stride Running Coach//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${escIcs(name)}`, 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const w of workouts.filter((x) => x.date >= from && x.type !== 'rest' && (x.date >= today ? x.status === 'planned' : x.status === 'completed'))) {
    const d = w.date.replace(/-/g, '');
    const done = w.status === 'completed';
    const desc = [w.purpose, '', ...flattenSteps(w.steps || []).map((s) => `• ${s.label}: ${stepValue(s)}`)].join('\n');
    lines.push('BEGIN:VEVENT', `UID:${w.id}@stride`, `DTSTAMP:${stamp}`, `LAST-MODIFIED:${stamp}`, `DTSTART:${d}T${hour}`, `DURATION:PT${Math.max(10, Math.round((w.estDuration || 1800) / 60))}M`,
      `SUMMARY:${escIcs(`${done ? '✓ ' : ''}${w.title}`)}`, `DESCRIPTION:${escIcs(desc)}`, `STATUS:CONFIRMED`);
    if (alarms && !done) lines.push('BEGIN:VALARM', 'TRIGGER:-PT30M', 'ACTION:DISPLAY', `DESCRIPTION:${escIcs(w.title)}`, 'END:VALARM');
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
