// Return-from-break model — pure, DOM-free, deterministic, unit-tested in Node.
//
// When no run has been recorded for a long stretch, aerobic fitness and running-specific
// tolerance (tendons, bones, muscles) decline. This module estimates how much, and builds a
// conservative rebuild: lower pace targets, a stepped volume ramp, and a period of easy-only
// running. It follows the widely used Daniels "time off" guidance: little change up to ~5 days,
// a modest loss over 1–4 weeks, and a substantial loss after ~8 weeks, with a larger effect the
// less active you were. Fitness usually returns faster than it was lost, so the adaptive coach
// is left to raise paces again once your runs show it (it needs 3+ sessions).

import { addDays, diffDays } from '../core/dates.js';

export const BREAK_MIN_DAYS = 7;    // shortest gap the tool will adjust for
export const BREAK_PROMPT_DAYS = 10; // gap at which the app proactively offers it

const RUN_TYPES = new Set(['strength', 'mobility', 'rest', 'cross']);
const isRunActivity = (a) => a && !RUN_TYPES.has(a.type) && (a.duration || 0) >= 300;

/**
 * Most recent day you ran, and the gap to today.
 * Uses recorded activities and completed plan runs. Before any run is logged, the gap is counted
 * from the day the plan was activated, never from earlier.
 */
export function lastRunGap({ activities = [], workouts = [], plan = null, today }) {
  let last = null;
  for (const a of activities) if (isRunActivity(a) && a.date <= today && (!last || a.date > last)) last = a.date;
  for (const w of workouts) if (w.status === 'completed' && !RUN_TYPES.has(w.type) && w.date <= today && (!last || w.date > last)) last = w.date;
  const anchor = plan?.activatedAt ? String(plan.activatedAt).slice(0, 10) : plan?.startDate || null;
  const from = last && anchor ? (last > anchor ? last : anchor) : last || anchor;
  if (!from) return { lastRun: last, from: null, days: 0 };
  return { lastRun: last, from, days: Math.max(0, diffDays(from, today)) };
}

/** Fraction of running fitness (VDOT) lost after `days` without running, before modifiers. */
export function baseFitnessLoss(days) {
  if (days <= 5) return 0;
  if (days <= 28) return 0.003 * (days - 5);                 // ≈ 7 % at 4 weeks
  if (days <= 56) return 0.069 + 0.002 * (days - 28);        // ≈ 12.5 % at 8 weeks
  return Math.min(0.2, 0.125 + 0.00117 * (days - 56));       // ≈ 20 % ceiling by ~4 months
}

const ACTIVITY = {
  none: { factor: 1, label: 'No exercise' },
  some: { factor: 0.75, label: 'Some cross-training or the odd run' },
  regular: { factor: 0.5, label: 'Regular cross-training (bike, swim, elliptical…)' },
};
const REASON = {
  busy: { factor: 1, label: 'Busy / life got in the way' },
  travel: { factor: 1, label: 'Travel or deployment' },
  illness: { factor: 1.1, label: 'Illness' },
  injury: { factor: 1.1, label: 'Injury' },
  other: { factor: 1, label: 'Other' },
};
export const BREAK_REASONS = REASON;
export const BREAK_ACTIVITY = ACTIVITY;

/** Volume ramp (fraction of your pre-break weekly volume) and easy-only period by gap length. */
function rampFor(days) {
  if (days < 14) return { ramp: [0.8], easyDays: 5, label: 'Short break' };
  if (days < 28) return { ramp: [0.5, 0.75], easyDays: 7, label: '2–4 week break' };
  if (days < 56) return { ramp: [0.5, 0.65, 0.8], easyDays: 14, label: '4–8 week break' };
  if (days < 90) return { ramp: [0.33, 0.5, 0.65, 0.8], easyDays: 14, label: '8–12 week break' };
  return { ramp: [0.33, 0.5, 0.6, 0.7, 0.85], easyDays: 21, label: 'Extended break (3+ months)' };
}

const round1 = (x) => Math.round(x * 10) / 10;

/**
 * Assess a break and build the rebuild.
 *  days     gap length (days since last run)
 *  reason   busy | travel | illness | injury | other
 *  activity none | some | regular — what you did during the break
 *  feel     good | ok | rusty — how you feel now (rusty adds a ramp week)
 *  vdot     current plan VDOT (null for effort-based plans)
 *  today, raceDate, painNow
 */
export function assessBreak({ days, reason = 'busy', activity = 'none', feel = 'ok', vdot = null, today, raceDate = null, painNow = false }) {
  const d = Math.max(0, Math.round(days || 0));
  if (d < BREAK_MIN_DAYS) return { needed: false, days: d };
  const act = ACTIVITY[activity] || ACTIVITY.none;
  const why = REASON[reason] || REASON.other;
  const loss = Math.min(0.2, baseFitnessLoss(d) * act.factor * why.factor);
  const r = rampFor(d);
  let ramp = r.ramp.slice();
  // Regular cross-training keeps the heart and lungs fit; legs still need a re-introduction.
  if (activity === 'regular' && ramp.length > 1) ramp = ramp.slice(1);
  if (feel === 'rusty' || reason === 'injury' || reason === 'illness') ramp = [Math.max(0.3, ramp[0] - 0.1), ...ramp];
  if (feel === 'good' && ramp.length > 2) ramp = ramp.slice(1);
  ramp = ramp.map((x) => round1(Math.min(0.95, x)));
  const easyDays = r.easyDays + (reason === 'injury' || reason === 'illness' ? 7 : 0);
  const newVdot = vdot ? round1(Math.max(vdot * (1 - loss), 20)) : null;
  const rebuildEnd = addDays(today, ramp.length * 7 - 1);
  const notes = [];
  notes.push(`${d} days since your last run — ${r.label.toLowerCase()}.`);
  notes.push(loss > 0.005 ? `Estimated running fitness change: about −${Math.round(loss * 100)}%${activity !== 'none' ? ` (less because you stayed active: ${act.label.toLowerCase()})` : ''}.` : 'Your aerobic fitness is likely almost unchanged.');
  notes.push(`Weekly volume rebuilds over ${ramp.length} week${ramp.length === 1 ? '' : 's'}: ${ramp.map((x) => `${Math.round(x * 100)}%`).join(' → ')} of what you were running, then normal progression resumes.`);
  notes.push(`Easy running only for the first ${easyDays} days so tendons and muscles re-adapt before harder sessions.`);
  const warnings = [];
  if (reason === 'injury' || painNow) warnings.push('After an injury, return only once you can walk briskly and jog lightly without pain. If anything hurts during or after a run, stop and get it checked by a medical professional.');
  if (reason === 'illness') warnings.push('After illness, if you still have a fever, chest symptoms or unusual breathlessness, wait and check with a doctor before running.');
  let raceNote = null;
  if (raceDate && raceDate >= today) {
    const toRace = diffDays(today, raceDate);
    if (toRace <= ramp.length * 7 + 14) raceNote = `Your race is ${toRace} days away and overlaps the rebuild. Consider running it for fun rather than a time, or choosing a later goal.`;
    else if (loss >= 0.05) raceNote = 'Your race target may need to ease slightly; the plan summary will show whether it still looks realistic.';
  }
  return {
    needed: true, days: d, reason, activity, feel, loss: round1(loss * 1000) / 1000,
    vdotBefore: vdot, vdotAfter: newVdot, ramp, easyDays, rebuildEnd, notes, warnings, raceNote,
    retestAfter: newVdot && loss >= 0.05 ? addDays(today, ramp.length * 7 + 7) : null,
  };
}

/**
 * Plan adjustments that implement an assessed break, starting `today`.
 * gapStart = the last day you ran (volume progression is frozen from then until today).
 */
export function breakAdjustments(res, { today, gapStart, id = `ret-${today}` }) {
  return [
    { id, type: 'return', start: today, gapStart: gapStart || addDays(today, -res.days), ramp: res.ramp, days: res.days },
    { id: `${id}-easy`, type: 'restrict', mode: 'easy', start: today, end: addDays(today, res.easyDays - 1), reason: 'return' },
  ];
}
