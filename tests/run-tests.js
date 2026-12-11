// Engine + timer unit tests. Run: node tests/run-tests.js  (no dependencies)
import { generatePlan } from '../js/engine/training-engine.js';
import { vdotFromRace, predictTime, trainingPaces } from '../js/engine/vdot.js';
import { checkGoal, evaluateFitness } from '../js/engine/assessment.js';
import { moveWorkout, validateMove, mergeRegenerated, analyzePerformance, effectiveStatus } from '../js/engine/adjustments.js';
import { isHard, isRun, flattenSteps } from '../js/engine/workout-utils.js';
import { addDays, diffDays, weekday, startOfWeek as startOfWeekT } from '../js/core/dates.js';
import * as WS from '../js/services/workout-session.js';
import { analyzeMissed, summarizeChanges, safeDays } from '../js/engine/scheduler.js';
import { analyzeTrends, effectivePaces, recommendFromCheckin, assessmentDue, evaluateWorkout, vdotFromThreshold, reduceWorkout } from '../js/engine/performance.js';
import { validateBackup } from '../js/core/migrate.js';
import { planReschedule, applyUpdates, nextSuitableDay, isDemanding } from '../js/engine/reschedule.js';
import { paceToSpeed, speedToPace, roundSpeed, stepSpeed, distanceFromLog, speedStatus, convertSpeed } from '../js/engine/treadmill.js';
import { playlistPrompt } from '../js/engine/playlist.js';
import { lastRunGap, baseFitnessLoss, assessBreak, breakAdjustments, BREAK_MIN_DAYS } from '../js/engine/detraining.js';
import { withSpeedEdits, originalActivity, currentEdits, recordedSpeed, canEditSpeeds, averageSpeed, distanceAt } from '../js/engine/speed-edit.js';

let pass = 0, fail = 0;
const t = (name, fn) => { try { fn(); pass++; console.log('  ✓', name); } catch (e) { fail++; console.log('  ✗', name, '\n     ', e.message); } };
const ok = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const near = (a, b, tol, m) => ok(Math.abs(a - b) <= tol, `${m || ''} expected ${b}±${tol}, got ${a}`);

const TODAY = '2026-11-23';
const base = (over = {}) => ({
  profile: { age: 35 }, unit: 'km', startDate: TODAY,
  fitness: { experience: 'intermediate', frequency: 4, weeklyDist: 35000, longestRun: 14000, longestContinuousMin: 90, benchmarks: [{ dist: '5k', timeSec: 22 * 60, date: '2026-10-20' }] },
  goal: { type: 'half-improve', raceDate: '2027-03-07', targetTimeSec: 6300 },
  availability: { daysPerWeek: 5, days: [1, 2, 3, 4, 6, 0], longRunDay: 0, weekdayMin: 75, weekendMin: 150 },
  prefs: { mode: 'distance', progression: 'moderate', strength: { on: true, sessions: 2, minutes: 25, equipment: ['none'] }, mobility: { on: true, sessions: 1, minutes: 15 } },
  injury: {}, adjustments: [], ...over,
});
const gen = (inp) => generatePlan(inp, { planId: 'p', today: TODAY });

function invariants(plan, workouts, inp) {
  const runs = workouts.filter(isRun);
  // no workouts before start
  ok(workouts.every((w) => w.date >= inp.startDate), 'workout before start date');
  // only on available days (race/assessment excepted)
  const avail = new Set(inp.availability.days);
  ok(runs.filter((w) => w.type !== 'race').every((w) => avail.has(weekday(w.date))), 'run on unavailable day');
  // no consecutive hard days
  const hard = runs.filter((w) => isHard(w) || w.type === 'long').map((w) => w.date).sort();
  for (let i = 1; i < hard.length; i++) {
    const race = runs.find((w) => w.type === 'race');
    if (race && (hard[i] === race.date || hard[i - 1] === race.date)) continue;
    ok(diffDays(hard[i - 1], hard[i]) >= 2, `consecutive hard days ${hard[i - 1]} ${hard[i]}`);
  }
  // weekly volume: no non-recovery jump > 12 % (plus 1 km slack) between standard weeks
  const vols = plan.summary.weekVols;
  plan.weeks.forEach((wk, i) => {
    if (i === 0 || wk.type !== 'standard' || plan.weeks[i - 1].type !== 'standard' || plan.weeks[i - 1].recovery || wk.recovery || i === 1) return;
    // returning to volume you've already run (rebuild after a break) may step up faster, but ≤ ~35 %
    if (wk.rebuild != null || plan.weeks[i - 1].rebuild != null) { ok(vols[i] <= vols[i - 1] * 1.35 + 1500, `rebuild week ${i + 1} jump ${vols[i - 1]} → ${vols[i]}`); return; }
    ok(vols[i] <= vols[i - 1] * 1.13 + 1500, `week ${i + 1} jump ${vols[i - 1]} → ${vols[i]}`);
  });
  // max one run per day
  const byDate = {};
  runs.forEach((w) => { byDate[w.date] = (byDate[w.date] || 0) + 1; });
  ok(Object.values(byDate).every((n) => n === 1), 'two runs on one day');
  // every workout has steps & sane estimates
  runs.forEach((w) => { ok(w.steps.length > 0, 'run without steps'); ok(w.estDuration > 0 && w.estDuration < 5 * 3600, 'bad duration ' + w.estDuration); });
}

console.log('VDOT model');
t('25:00 5K ≈ VDOT 38.3', () => near(vdotFromRace(5000, 1500), 38.3, 0.2));
t('predictTime inverts vdotFromRace', () => near(predictTime(vdotFromRace(10000, 2700), 10000), 2700, 1));
t('zones ordered fast→slow', () => { const p = trainingPaces(45); ok(p.rep[0] < p.interval[0] && p.interval[0] < p.threshold[0] && p.threshold[0] < p.marathon[0] && p.marathon[0] < p.easy[0]); });

console.log('Plan generation');
t('intermediate half marathon with race date', () => {
  const inp = base(); const { plan, workouts } = gen(inp);
  invariants(plan, workouts, inp);
  ok(plan.raceDate === '2027-03-07'); ok(workouts.some((w) => w.type === 'race' && w.date === '2027-03-07'), 'race scheduled');
  ok(plan.phases.map((p) => p.phase).includes('taper'), 'has taper');
  ok(plan.summary.longestRun >= 16000, 'long run reaches ≥16 km: ' + plan.summary.longestRun);
  ok(plan.weeks.some((w) => w.recovery), 'has recovery weeks');
  ok(workouts.some((w) => w.type === 'strength') && workouts.some((w) => w.type === 'mobility'), 'supplemental scheduled');
});
t('complete beginner gets run-walk progression and no intervals early', () => {
  const inp = base({ fitness: { experience: 'beginner', frequency: 0, weeklyDist: 0, longestRun: 0, longestContinuousMin: 1, benchmarks: [] }, goal: { type: '5k-complete' }, availability: { daysPerWeek: 3, days: [1, 3, 6], longRunDay: 6, weekdayMin: 45, weekendMin: 60 } });
  const { plan, workouts } = gen(inp);
  invariants(plan, workouts, inp);
  ok(plan.phases[0].phase === 'ladder', 'starts with run-walk');
  ok(workouts.filter((w) => w.week <= 3).every((w) => !['intervals', 'tempo', 'threshold'].includes(w.type)), 'no hard work early');
  ok(plan.paces === null, 'no invented paces without data');
  ok(workouts.some((w) => w.type === 'race'), 'ends with goal 5K');
});
t('advanced marathon performance plan', () => {
  const inp = base({ fitness: { experience: 'advanced', frequency: 4, weeklyDist: 80000, longestRun: 26000, longestContinuousMin: 150, benchmarks: [{ dist: 'half', timeSec: 5040, date: '2026-10-01' }] }, goal: { type: 'marathon-improve', raceDate: '2027-04-18', targetTimeSec: 10500 }, availability: { daysPerWeek: 6, days: [0, 1, 2, 3, 4, 5, 6], longRunDay: 0, weekdayMin: 90, weekendMin: 210 } });
  const { plan, workouts } = gen(inp);
  invariants(plan, workouts, inp);
  ok(plan.summary.longestRun >= 29000, 'marathon long run ≥29 km');
  ok(workouts.some((w) => w.title.includes('Marathon Pace')), 'marathon-pace long runs');
  ok(workouts.some((w) => w.type === 'intervals') && workouts.some((w) => w.type === 'threshold'), 'speed + threshold');
  const taper = plan.weeks.filter((w) => w.phase === 'taper');
  ok(taper.length === 3, '3-week taper');
});
for (const [goal, d] of [['5k-improve', 5000], ['10k-improve', 10000], ['half-complete', 21097.5], ['marathon-complete', 42195]]) {
  t(`${goal} plan without date is valid`, () => {
    const inp = base({ goal: { type: goal } });
    const { plan, workouts } = gen(inp);
    invariants(plan, workouts, inp);
    const race = workouts.find((w) => w.type === 'race');
    ok(race && Math.abs(flattenSteps(race.steps).find((s) => s.kind === 'work').value - d) < 1, 'race distance');
  });
}
t('time-based preference produces time steps', () => {
  const { workouts } = gen(base({ prefs: { ...base().prefs, mode: 'time' } }));
  const easy = workouts.find((w) => w.type === 'easy');
  ok(easy.steps[0].measure === 'time');
});
t('current pain → no hard sessions, flat volume', () => {
  const inp = base({ injury: { has: true, painNow: true } });
  const { plan, workouts } = gen(inp);
  ok(!workouts.some((w) => ['intervals', 'tempo', 'threshold', 'hills', 'fartlek'].includes(w.type)), 'hard workouts present');
  ok(plan.warnings.some((w) => /medical/i.test(w.msg)), 'medical warning');
});
t('too-aggressive goal is flagged with a recommended date', () => {
  const inp = base({ fitness: { experience: 'recreational', frequency: 2, weeklyDist: 10000, longestRun: 5000, longestContinuousMin: 35, benchmarks: [] }, goal: { type: 'marathon-complete', raceDate: '2027-01-10' } });
  const c = checkGoal(inp, evaluateFitness(inp, TODAY), TODAY);
  ok(c.level === 'aggressive' && c.recommendedDate > '2027-01-10', JSON.stringify(c));
});
t('unrealistic target time is flagged', () => {
  const inp = base({ goal: { type: '5k-improve', raceDate: '2027-01-10', targetTimeSec: 17 * 60 } });
  const c = checkGoal(inp, evaluateFitness(inp, TODAY), TODAY);
  ok(c.targetTooFast && c.achievableTimeSec > 17 * 60);
});
t('deterministic: same inputs → identical plan', () => {
  ok(JSON.stringify(gen(base()).workouts) === JSON.stringify(gen(base()).workouts));
});
t('travel (no running) blocks days and reduces the following week', () => {
  const plain = gen(base());
  const adj = gen(base({ adjustments: [{ id: 'a', type: 'travel', start: '2026-12-14', end: '2026-12-20', mode: 'none' }] }));
  ok(!adj.workouts.some((w) => isRun(w) && w.date >= '2026-12-14' && w.date <= '2026-12-20'), 'runs during travel');
  const wk = (r) => r.plan.weeks.find((w) => w.start === '2026-12-21').targetDist;
  ok(wk(adj) < wk(plain), 'week after travel not reduced');
});
t('illness → rest + easy-only return', () => {
  const { workouts } = gen(base({ adjustments: [{ id: 'i', type: 'illness', start: '2026-12-01', end: '2026-12-05' }] }));
  ok(!workouts.some((w) => isRun(w) && w.date >= '2026-12-01' && w.date <= '2026-12-05'));
  ok(!workouts.some((w) => isHard(w) && w.date >= '2026-12-06' && w.date <= '2026-12-08'), 'hard right after illness');
});

console.log('Adjustments');
t('moving a long run next to intervals warns', () => {
  const { workouts } = gen(base());
  const long = workouts.find((w) => w.type === 'long' && w.date > '2026-12-01');
  const q = workouts.find((w) => isHard(w) && w.type !== 'long' && w.date > long.date);
  const v = validateMove(workouts, long, addDays(q.date, -1), TODAY);
  ok(v.serious && v.warnings.some((x) => /hard|recovery/i.test(x)), v.warnings.join("|"));
});
t('moveWorkout swaps and leaves rest marker', () => {
  const { workouts } = gen(base());
  const w = workouts.find((x) => x.type === 'easy' && x.date > TODAY);
  const changed = moveWorkout(workouts, w, addDays(w.date, 1));
  ok(changed[0].date === addDays(w.date, 1) && changed[0].movedFrom === w.date);
});
t('regeneration preserves history and user workouts', () => {
  const { workouts } = gen(base());
  const past = workouts.filter((w) => w.date < '2026-12-10').map((w) => ({ ...w, status: isRun(w) ? 'completed' : w.status }));
  const user = { id: 'user-1', date: '2026-12-20', source: 'user', status: 'planned', type: 'custom', steps: [] };
  const old = [...past, ...workouts.filter((w) => w.date >= '2026-12-10'), user];
  const regen = gen(base({ availability: { ...base().availability, daysPerWeek: 4 } }));
  const m = mergeRegenerated(old, regen.workouts, '2026-12-10');
  ok(m.workouts.filter((w) => w.status === 'completed').length === past.filter((w) => w.status === 'completed').length, 'history lost');
  ok(m.workouts.some((w) => w.id === 'user-1'), 'user workout lost');
});
t('past planned runs show as missed (never auto-rescheduled)', () => {
  ok(effectiveStatus({ status: 'planned', type: 'easy', date: '2026-11-01' }, TODAY) === 'missed');
});
t('performance analysis suggests faster paces after consistent beats', () => {
  const lap = (avg) => ({ kind: 'work', duration: 240, targetPace: [270, 280], avgPace: avg });
  const acts = [1, 2, 3, 4].map((i) => ({ date: `2026-11-0${i}`, rpe: 6, laps: [lap(255), lap(258)] }));
  const r = analyzePerformance(acts, 45);
  ok(r.status === 'exceeding' && r.suggestion.newVdot === 46);
  ok(analyzePerformance(acts.slice(0, 2), 45).status === 'insufficient', 'single workouts must not trigger changes');
});

console.log('Workout timer');
const workout = { id: 'w', title: '5 × 800m', type: 'intervals', steps: [
  { kind: 'warmup', label: 'Warm-up', measure: 'time', value: 600, zone: 'easy' },
  { repeat: 5, dropLastRecovery: true, steps: [{ kind: 'work', label: '800m', measure: 'distance', value: 800, zone: 'interval' }, { kind: 'recover', label: 'Jog', measure: 'time', value: 120, zone: 'recovery' }] },
  { kind: 'cooldown', label: 'Cool-down', measure: 'time', value: 600, zone: 'easy' }] };
t('flatten: 1 + 5×2 − 1 + 1 = 11 steps', () => ok(flattenSteps(workout.steps).length === 11));
t('auto-advances time steps using timestamps, even after a long gap', () => {
  const s = WS.createSession(workout, { mode: 'timer', paces: trainingPaces(45), now: 0 });
  WS.start(s, 1000);
  WS.tick(s, 1000 + 599_000); ok(s.stepIndex === 0, 'advanced early');
  const ev = WS.tick(s, 1000 + 600_500); ok(s.stepIndex === 1, 'did not advance'); ok(ev.some((e) => e.type === 'step'));
  // jump far ahead as if the phone was locked: catches up several steps at once
  WS.tick(s, 1000 + 600_000 + 3 * (s.steps[1].value + 120) * 1000 + 500);
  ok(s.stepIndex >= 7, 'catch-up failed: ' + s.stepIndex);
});
t('pause/resume preserves elapsed time exactly', () => {
  const s = WS.createSession(workout, { mode: 'timer', now: 0 });
  WS.start(s, 0); WS.pause(s, 100_000); WS.resume(s, 400_000);
  ok(WS.elapsedMs(s, 450_000) === 150_000, String(WS.elapsedMs(s, 450_000)));
  ok(s.stepIndex === 0);
});
t('state survives JSON round-trip (crash recovery)', () => {
  const s = WS.createSession(workout, { mode: 'timer', now: 0 });
  WS.start(s, 0); WS.tick(s, 700_000);
  const r = JSON.parse(JSON.stringify(s));
  ok(WS.elapsedMs(r, 700_000) === 700_000 && r.stepIndex === s.stepIndex);
});
t('distance steps advance on GPS distance', () => {
  const s = WS.createSession(workout, { mode: 'gps', paces: trainingPaces(45), now: 0 });
  WS.start(s, 0); WS.tick(s, 601_000); ok(s.stepIndex === 1);
  let lat = 40, tm = 601_000;
  for (let i = 0; i < 90; i++) { lat += 0.00009; tm += 2000; WS.addGpsPoint(s, { lat, lng: -75, acc: 5, t: tm }); WS.tick(s, tm); }
  ok(s.stepIndex >= 2, 'did not advance after ~900 m: dist ' + Math.round(s.distance));
  ok(s.laps[1].distance >= 790, 'lap distance ' + s.laps[1].distance);
});
t('GPS jumps are rejected', () => {
  const s = WS.createSession(workout, { mode: 'gps', now: 0 });
  WS.start(s, 0);
  WS.addGpsPoint(s, { lat: 40, lng: -75, acc: 5, t: 1000 });
  WS.addGpsPoint(s, { lat: 40.01, lng: -75, acc: 5, t: 2000 }); // 1.1 km in 1 s
  ok(s.distance === 0);
});
t('skip / previous interval', () => {
  const s = WS.createSession(workout, { mode: 'timer', now: 0 });
  WS.start(s, 0); WS.next(s, 5000); ok(s.stepIndex === 1 && s.laps[0].skipped);
  WS.prev(s, 6000); ok(s.stepIndex === 0 && s.laps.length === 0);
});
t('finish produces an activity with completion %', () => {
  const s = WS.createSession(workout, { mode: 'timer', paces: trainingPaces(45), now: 0 });
  WS.start(s, 0); WS.tick(s, 30 * 60_000); WS.finish(s, 30 * 60_000 + 1);
  const a = WS.toActivity(s, { date: TODAY, rpe: 7 });
  ok(a.duration === 1800 && a.completionPct > 50 && a.distance > 0 && a.distanceEstimated);
});

console.log('Intelligent scheduling');
const doneBefore = (ws, d, except) => ws.map((x) => (x.date < d && x.id !== except && isRun(x) ? { ...x, status: 'completed' } : x));
const plan10 = () => { const inp = base({ goal: { type: '10k-improve', raceDate: '2027-02-21' }, availability: { daysPerWeek: 4, days: [1, 2, 3, 4, 5, 6, 0], longRunDay: 0, weekdayMin: 75, weekendMin: 150 }, prefs: { mode: 'distance', progression: 'moderate' } }); const r = gen(inp); r.plan.inputs = inp; return r; };
t('missed easy run → skip recommended (never crammed)', () => {
  const { plan, workouts } = plan10();
  const w = workouts.find((x) => x.type === 'easy' && x.date > '2026-12-01');
  const r = analyzeMissed(doneBefore(workouts, addDays(w.date, 1), w.id), w, { plan, today: addDays(w.date, 1) });
  ok(r.options[0].id === 'skip' && r.options[0].primary, r.options.map((o) => o.id).join());
  ok(r.analysis.length >= 4, 'analysis bullets');
});
t('missed quality → moved to a safe day with 48 h around hard sessions', () => {
  const { plan, workouts } = plan10();
  const w = workouts.find((x) => isHard(x) && x.date > '2026-12-07' && weekday(x.date) <= 3 && weekday(x.date) >= 1);
  const today = addDays(w.date, 1);
  const r = analyzeMissed(doneBefore(workouts, today, w.id), w, { plan, today });
  const mv = r.options.find((o) => o.id === 'move');
  if (mv) {
    const d = mv.movedTo;
    const others = workouts.filter((x) => x.id !== w.id && (isHard(x) || x.type === 'long') && x.status === 'planned');
    ok(!others.some((x) => Math.abs(diffDays(x.date, d)) < 2), 'adjacent hard ' + d);
    ok(d >= today && d <= addDays(w.date, 6 - ((weekday(w.date) + 6) % 7)), 'outside week');
  } else ok(r.options[0].id === 'skip', 'should skip when no safe day');
});
t('missed long run → move or cap next long run', () => {
  const { plan, workouts } = plan10();
  const w = workouts.find((x) => x.type === 'long' && x.date > '2026-12-10');
  const r = analyzeMissed(doneBefore(workouts, addDays(w.date, 1), w.id), w, { plan, today: addDays(w.date, 1) });
  ok(r.options.some((o) => o.id === 'adjust-long' || o.id === 'move' || o.id === 'skip'));
  const adj = r.options.find((o) => o.id === 'adjust-long');
  if (adj) ok(adj.updates[1].estDistance <= w.estDistance * 1.08, 'next long not capped');
});
t('several missed sessions → reduce upcoming mileage', () => {
  const { plan, workouts } = plan10();
  const today = '2026-12-17';
  const ws = workouts.map((x) => (isRun(x) && x.date >= '2026-12-08' && x.date < today ? { ...x, status: 'missed' } : x));
  const w = ws.find((x) => isHard(x) && x.date >= '2026-12-08' && x.date < today);
  const r = analyzeMissed(ws, w, { plan, today });
  ok(r.options[0].id === 'reduce' && r.options[0].adjustments[0].type === 'hold');
});
t('unavailable day reorganises the week onto another available day', () => {
  const inp = plan10().plan.inputs;
  const before = gen(inp);
  const d = before.workouts.find((x) => x.type === 'easy' && x.date > '2026-12-07').date;
  const after = gen({ ...inp, adjustments: [{ id: 'u', type: 'unavailable', start: d, end: d }] });
  ok(!after.workouts.some((x) => isRun(x) && x.date === d), 'still runs that day');
  const wk = (r) => r.workouts.filter((x) => isRun(x) && x.date >= startOfWeekT(d) && x.date <= addDays(startOfWeekT(d), 6)).length;
  ok(wk(after) === wk(before), `run count changed ${wk(before)}→${wk(after)}`);
});
t('restriction (easy only) removes hard sessions in range', () => {
  const inp = plan10().plan.inputs;
  const r = gen({ ...inp, adjustments: [{ id: 'r', type: 'restrict', mode: 'easy', start: '2026-12-14', end: '2026-12-27' }] });
  ok(!r.workouts.some((x) => isHard(x) && x.date >= '2026-12-14' && x.date <= '2026-12-27'));
});
t('change summary reports moved workouts and race realism', () => {
  const { plan, workouts } = plan10();
  const w = workouts.find((x) => x.type === 'easy' && x.date > '2026-12-01');
  const after = workouts.map((x) => (x.id === w.id ? { ...x, date: addDays(x.date, 1) } : x));
  const s = summarizeChanges(workouts, after, { beforePlan: plan, afterPlan: plan, today: TODAY, title: 't', reason: 'r' });
  ok(s.moved.length === 1 && s.race && typeof s.race.ok === 'boolean');
});
t('move validation flags taper conflicts and weekly mileage', () => {
  const { plan, workouts } = plan10();
  const q = workouts.find((x) => isHard(x) && x.type !== 'race' && x.date < '2027-02-01');
  const v = validateMove(workouts, q, addDays(plan.raceDate, -2), TODAY, { plan });
  ok(v.serious && v.warnings.some((x) => /taper/i.test(x)), v.warnings.join('|'));
});

console.log('Adaptive coaching');
const mkAct = (i, zone, target, avg, rpe, type = 'tempo') => ({ id: 'a' + zone + i, date: addDays('2026-11-01', i * 3), type, rpe, distance: 8000, duration: 2400, laps: [{ kind: 'work', zone, targetPace: target, avgPace: avg, duration: 1200, distance: 4000 }] });
t('per-zone suggestion after 3+ consistently fast tempo runs (with explanation & old/new paces)', () => {
  const plan = { vdot: 45, paces: effectivePaces(45, {}), paceOffsets: {} };
  const tp = plan.paces.threshold;
  const acts = [0, 1, 2, 3].map((i) => mkAct(i, 'threshold', tp, tp[0] * 0.96, 6));
  const r = analyzeTrends({ activities: acts, workouts: [], plan, today: '2026-12-01' });
  ok(r.suggestion && r.suggestion.type === 'zones' && r.suggestion.newOffsets.threshold < 0, JSON.stringify(r.suggestion?.newOffsets));
  ok(/tempo and threshold/i.test(r.suggestion.explanation));
  ok(r.suggestion.oldPaces.threshold[0] > r.suggestion.newPaces.threshold[0], 'new pace not faster');
  ok(r.suggestion.newOffsets.threshold >= -25, 'capped');
});
t('a single unusually fast workout never triggers a change', () => {
  const plan = { vdot: 45, paces: effectivePaces(45, {}), paceOffsets: {} };
  const tp = plan.paces.threshold;
  const acts = [mkAct(0, 'threshold', tp, tp[0] * 0.85, 5)];
  ok(!analyzeTrends({ activities: acts, workouts: [], plan, today: '2026-12-01' }).suggestion);
  const four = [0, 1, 2, 3].map((i) => mkAct(i, 'threshold', tp, i === 0 ? tp[0] * 0.85 : (tp[0] + tp[1]) / 2, 6));
  ok(!analyzeTrends({ activities: four, workouts: [], plan, today: '2026-12-01' }).suggestion, 'outlier skewed result');
});
t('broad improvement across quality types → overall VDOT suggestion', () => {
  const plan = { vdot: 45, paces: effectivePaces(45, {}), paceOffsets: {} };
  const acts = [0, 1, 2, 3].flatMap((i) => [mkAct(i, 'threshold', plan.paces.threshold, plan.paces.threshold[0] * 0.96, 6), { ...mkAct(i + 10, 'interval', plan.paces.interval, plan.paces.interval[0] * 0.96, 7, 'intervals'), id: 'i' + i }]);
  const r = analyzeTrends({ activities: acts, workouts: [], plan, today: '2026-12-30' });
  ok(r.suggestion?.type === 'vdot' && r.suggestion.newVdot === 46);
});
t('rejected suggestion is not repeated for the same evidence', () => {
  const plan = { vdot: 45, paces: effectivePaces(45, {}), paceOffsets: {} };
  const tp = plan.paces.threshold;
  const acts = [0, 1, 2, 3].map((i) => mkAct(i, 'threshold', tp, tp[0] * 0.96, 6));
  const s = analyzeTrends({ activities: acts, workouts: [], plan, today: '2026-12-01' }).suggestion;
  ok(!analyzeTrends({ activities: acts, workouts: [], plan, today: '2026-12-01', decisions: { [s.key]: { accepted: false } } }).suggestion);
});
t('check-in: significant pain → rest + medical evaluation', () => {
  const r = recommendFromCheckin({ legs: 2, fatigue: 2, sleep: 2, pain: 'significant' }, { type: 'intervals', steps: [] });
  ok(r.level === 'rest' && r.medical && r.flagInjury);
});
t('check-in: fatigued before a hard day → replace with easy', () => {
  const r = recommendFromCheckin({ legs: 4, fatigue: 3, sleep: 3, pain: 'none' }, { type: 'tempo', steps: [] });
  ok(r.level === 'easy' && r.options.includes('easy'));
  ok(recommendFromCheckin({ legs: 1, fatigue: 2, sleep: 1, pain: 'none' }, { type: 'tempo', steps: [] }).level === 'go');
});
t('assessment recommended only after ~6 weeks, never in taper', () => {
  const { plan, workouts } = plan10();
  const tt = workouts.filter((w) => ['timetrial', 'assessment'].includes(w.type));
  const clean = workouts.filter((w) => !tt.includes(w));
  ok(!assessmentDue({ plan, workouts: clean, activities: [{ type: 'timetrial', date: '2026-12-20' }], today: '2027-01-05' }), 'too soon');
  ok(assessmentDue({ plan, workouts: clean, activities: [{ type: 'timetrial', date: '2026-11-20' }], today: '2027-01-12' }), 'should be due');
  ok(!assessmentDue({ plan, workouts: clean, activities: [], today: addDays(plan.raceDate, -5) }), 'taper');
});
t('threshold assessment converts to sensible VDOT', () => near(vdotFromThreshold(trainingPaces(45).threshold[0] + 4), 45, 2.5));
t('workout evaluation explains pacing', () => {
  const e = evaluateWorkout({ rpe: 6, laps: [1, 2, 3, 4].map((i) => ({ kind: 'work', zone: 'interval', targetPace: [240, 248], avgPace: 244, duration: 190, rep: i })) }, null);
  ok(e.on === 4 && /target range/.test(e.headline));
});
t('reduced workout has fewer reps', () => {
  const r = reduceWorkout({ title: 'x', steps: workout.steps }, 0.6);
  ok(r.steps[1].repeat === 3);
});

console.log('Data');
t('backup validation detects duplicates and bad files', () => {
  const state = { activities: [{ id: 'a1', date: '2026-11-01', duration: 100, distance: 1000 }], plans: [{ id: 'p1' }] };
  const v = validateBackup({ app: 'stride-running-coach', schemaVersion: 1, stores: { plans: [{ id: 'p1', weeks: [] }], workouts: [], activities: [{ id: 'a1', date: '2026-11-01', duration: 100 }, { id: 'a2', date: '2026-11-02', duration: 50 }], profile: { main: {} } } }, state);
  ok(v.ok && v.duplicates.activities === 1 && v.duplicates.plans === 1 && v.warnings.some((w) => /older version/.test(w)));
  ok(!validateBackup({ hello: 1 }, state).ok);
  ok(!validateBackup({ app: 'stride-running-coach', schemaVersion: 99, stores: {} }, state).ok, 'newer version should fail');
});

console.log('Treadmill coaching');
t('pace → speed: 6:00/mi = 10.0 mph, 5:00/km = 12.0 km/h', () => {
  near(paceToSpeed(360 / 1.609344, 'mph'), 10, 0.001);
  near(paceToSpeed(300, 'kmh'), 12, 0.001);
  near(speedToPace(10, 'mph') * 1.609344, 360, 0.01);
  near(speedToPace(12, 'kmh'), 300, 0.01);
  near(convertSpeed(10, 'mph', 'kmh'), 16.09, 0.01);
});
t('speeds round to 0.1 increments', () => {
  ok(roundSpeed(7.249) === 7.2 && roundSpeed(7.25) === 7.3 && roundSpeed(6.96) === 7.0);
  const v = paceToSpeed(8.5 * 60 / 1.609344, 'mph'); ok(roundSpeed(v) === 7.1, String(roundSpeed(v)));
});
t('pace range → speed range (slow pace = low speed), target = midpoint', () => {
  const r = stepSpeed({ kind: 'work', zone: 'tempo', targetPace: [300, 330] }, { unit: 'kmh' });
  ok(r.low === 10.9 && r.high === 12.0 && r.target === 11.4, JSON.stringify(r));
});
t('every segment of a multi-target workout gets its own speed', () => {
  const p = trainingPaces(45);
  const s = WS.createSession(workout, { mode: 'treadmill', paces: p, now: 0, speedUnit: 'mph' });
  const speeds = s.steps.map((x) => x.speed?.target);
  ok(speeds.every((v) => v > 3 && v < 12.6), speeds.join());
  ok(s.steps[0].speed.target < s.steps[1].speed.target && s.steps[2].speed.target < s.steps[1].speed.target, 'warmup < interval > recovery');
  ok(s.steps[1].measure === 'distance', 'treadmill keeps distance steps');
});
t('walk & effort-only plans still get sensible speeds (flagged estimated)', () => {
  ok(stepSpeed({ kind: 'walk', zone: 'walk', measure: 'time', value: 60 }, { unit: 'mph' }).target === 3.5);
  ok(stepSpeed({ kind: 'steady', zone: 'easy' }, { paces: null, assumedEasy: 420, unit: 'kmh' }).estimated);
  ok(stepSpeed({ kind: 'exercise', zone: null }, {}) === null);
});
t('distance integrates user-entered speeds, including a mid-workout change', () => {
  const log = [{ at: 0, mps: 3 }, { at: 60000, mps: 4 }];
  ok(distanceFromLog(log, 120000) === 420, String(distanceFromLog(log, 120000)));
  const s = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0, speedUnit: 'kmh' });
  WS.setTreadmillSpeed(s, 0, 10.8); WS.start(s, 0);
  WS.tick(s, 300_000); near(s.distance, 900, 1, '5 min @ 10.8 km/h');
  WS.setTreadmillSpeed(s, 300_000, 7.2);
  WS.tick(s, 600_000); near(s.distance, 1500, 1, '+5 min @ 7.2');
  ok(s.tm.changes.filter((c) => !c.auto).length === 2);
});
t('distance-based intervals advance from treadmill distance; laps record actual vs target speed', () => {
  const p = trainingPaces(45);
  const s = WS.createSession(workout, { mode: 'treadmill', paces: p, now: 0, speedUnit: 'kmh' });
  WS.setTreadmillSpeed(s, 0, s.steps[0].speed.target); WS.start(s, 0);
  WS.tick(s, 600_001); ok(s.stepIndex === 1, 'warm-up time step');
  WS.setTreadmillSpeed(s, 600_001, 16.0); // 4.444 m/s → 800 m in 180 s
  WS.tick(s, 600_001 + 179_000); ok(s.stepIndex === 1, 'advanced too early');
  WS.tick(s, 600_001 + 181_000); ok(s.stepIndex === 2, 'did not advance after 800 m');
  const lap = s.laps[1];
  ok(lap.treadmill && lap.tmAvgSpeed === 16 && lap.targetSpeed.target === s.steps[1].speed.target && Math.abs(lap.distance - 800) < 6, JSON.stringify(lap));
});
t('each new segment switches to its target speed at the exact segment start', () => {
  const s = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0 });
  WS.setTreadmillSpeed(s, 0, 6.0); WS.start(s, 0); WS.tick(s, 601_000);
  const tgt = s.steps[1].speed.target, auto = s.tm.changes.at(-1);
  ok(s.stepIndex === 1 && s.tm.selected === tgt && auto.auto && auto.at === 600_000, JSON.stringify(auto));
  ok(s.laps[0].tmAvgSpeed === 6.0, 'warm-up lap kept its own speed');
});
t('a manual change within a segment is kept until the next segment; catch-up switches at each boundary', () => {
  const s = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0 });
  WS.setTreadmillSpeed(s, 0, 6.0); WS.start(s, 0); WS.tick(s, 601_000);
  WS.setTreadmillSpeed(s, 610_000, 7.0); WS.tick(s, 620_000);
  ok(s.tm.selected === 7.0, 'manual speed overwritten mid-segment');
  const c = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0 });
  WS.setTreadmillSpeed(c, 0, 6.0); WS.start(c, 0); for (let k = 0; k < 6; k++) WS.tick(c, 1_200_000 + k * 1000); // phone locked through several segments, then live ticks resume
  const autos = c.tm.changes.filter((x) => x.auto);
  ok(autos.length >= 2 && autos.every((x, i) => i === 0 || x.at > autos[i - 1].at), 'boundaries not logged in order');
  ok(c.tm.speedLog.every((x, i) => i === 0 || x.at >= c.tm.speedLog[i - 1].at), 'speed log out of order');
});
t('30-second next-interval notice fires once; no off-target nag once speed auto-matches', () => {
  const s = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0 });
  WS.setTreadmillSpeed(s, 0, 5.5); WS.start(s, 0);
  const e1 = WS.tick(s, 571_000); ok(e1.some((e) => e.type === 'tmPre' && e.next.kind === 'work'), JSON.stringify(e1.map((e) => e.type)));
  ok(!WS.tick(s, 575_000).some((e) => e.type === 'tmPre'), 'repeated');
  WS.tick(s, 600_500); // interval starts — speed follows the target automatically
  ok(!WS.tick(s, 621_000).some((e) => e.type === 'tmReminder'), 'off-target reminder fired although speed was matched');
});
t('pause/resume keeps speed history and does not add distance while paused', () => {
  const s = WS.createSession(workout, { mode: 'treadmill', paces: trainingPaces(45), now: 0, speedUnit: 'kmh' });
  WS.setTreadmillSpeed(s, 0, 9); WS.start(s, 0); WS.tick(s, 120_000);
  WS.pause(s, 120_000); WS.tick(s, 400_000); WS.resume(s, 400_000);
  WS.setTreadmillSpeed(s, 400_000, 12); WS.tick(s, 460_000);
  near(s.distance, 300 + 200, 1, 'distance across pause');
  ok(s.tm.speedLog.length === 2 && s.tm.speedLog[1].at === 120_000, JSON.stringify(s.tm.speedLog));
  const a = WS.toActivity(s, { date: TODAY }); WS.finish(s, 460_000);
  ok(WS.toActivity(s, { date: TODAY }).treadmill.speedLog.length === 2);
});
t('speed status respects the prescribed range', () => {
  const r = { low: 6.6, high: 7.0 };
  ok(speedStatus(6.8, r) === 'on' && speedStatus(6.0, r) === 'slow' && speedStatus(7.3, r) === 'fast' && speedStatus(7.0, r) === 'on');
});
t('treadmill trends are analysed separately from outdoor GPS runs', () => {
  const plan = { vdot: 45, paces: effectivePaces(45, {}), paceOffsets: {} };
  const tp = plan.paces.threshold;
  const out = [0, 1].map((i) => mkAct(i, 'threshold', tp, (tp[0] + tp[1]) / 2, 6));
  const tm = [2, 3, 4].map((i) => ({ ...mkAct(i, 'threshold', tp, tp[0] * 0.96, 6), id: 'tm' + i, source: 'treadmill', laps: [{ kind: 'work', zone: 'threshold', targetPace: tp, avgPace: tp[0] * 0.96, duration: 1200, distance: 4000, treadmill: true }] }));
  const r = analyzeTrends({ activities: [...out, ...tm], workouts: [], plan, today: '2026-12-30' });
  ok(r.groups.threshold.source === 'treadmill' && r.suggestion && /treadmill/i.test(r.suggestion.explanation), JSON.stringify(r.groups.threshold));
});

console.log('Effort (RPE) guidance');
{
  const { effortGuide, startingPace, parseRpe } = await import('../js/engine/effort.js');
  t('RPE ranges parse and map to the 1–10 scale', () => { ok(JSON.stringify(parseRpe('3–4')) === '[3,4]' && JSON.stringify(parseRpe('9')) === '[9,9]'); const g = effortGuide('easy', null); ok(g.scale.map((x) => x.n).join() === '3,4' && /full sentences/.test(g.talk)); });
  t('starting pace for effort-only plans is a conservative estimate (labelled as such)', () => {
    const sp = startingPace('easy', { paces: null, assumedEasy: 400, paceConfidence: 'none' });
    ok(sp.basis === 'experience' && sp.range[0] < 400 && sp.range[1] > 400 * 1.05, JSON.stringify(sp));
    const tempo = startingPace('tempo', { paces: null, assumedEasy: 400 });
    ok(tempo.range[1] < sp.range[0], 'tempo should start faster than easy');
  });
  t('with only an easy pace, the estimate is based on it; with zones, the real zone is used', () => {
    ok(startingPace('easy', { paces: { easy: [380, 410] }, assumedEasy: 395, paceConfidence: 'low' }).basis === 'zones');
    ok(startingPace('tempo', { paces: { easy: [380, 410] }, assumedEasy: 395, paceConfidence: 'low' }).basis === 'easyPace');
    const p = trainingPaces(45); ok(startingPace('threshold', { paces: p }).range[0] === p.threshold[0]);
  });
}

console.log('Pause / resume');
t('GPS: readings while paused are ignored and resume creates no distance jump', () => {
  const s = WS.createSession(workout, { mode: 'gps', paces: trainingPaces(45), now: 0 });
  WS.start(s, 0);
  let lat = 40;
  for (let i = 1; i <= 10; i++) { lat += 0.00009; WS.addGpsPoint(s, { lat, lng: -75, acc: 5, t: i * 4000 }); }
  const before = s.distance;
  WS.pause(s, 40_000);
  for (let i = 1; i <= 30; i++) { lat += 0.0009; WS.addGpsPoint(s, { lat, lng: -75, acc: 5, t: 40_000 + i * 4000 }); } // walked 3 km while paused
  ok(s.distance === before, 'distance grew while paused');
  WS.resume(s, 400_000);
  WS.addGpsPoint(s, { lat, lng: -75, acc: 5, t: 401_000 }); // first fix after resume = anchor only
  ok(s.distance === before, 'jump on resume: ' + (s.distance - before));
  lat += 0.00009; WS.addGpsPoint(s, { lat, lng: -75, acc: 5, t: 405_000 });
  near(s.distance - before, 10, 1, 'normal accumulation after resume');
  ok(s.paceSamples.every((p) => p.t >= 400_000), 'stale pace samples kept');
});
t('paused time excluded from active duration and pace; paused total tracked', () => {
  const s = WS.createSession(workout, { mode: 'timer', now: 0 });
  WS.start(s, 0); WS.pause(s, 300_000);
  ok(WS.pausedMsTotal(s, 480_000) === 180_000);
  WS.resume(s, 480_000); WS.pause(s, 600_000); WS.resume(s, 660_000);
  ok(WS.elapsedMs(s, 700_000) === 460_000 && WS.pausedMsTotal(s, 700_000) === 240_000 && s.pauseCount === 2);
  s.distance = 2000; WS.finish(s, 700_000);
  const a = WS.toActivity(s, { date: TODAY, manualDistance: 2000 });
  ok(a.duration === 460 && a.pausedSec === 240 && Math.abs(a.avgPace - 230) < 1, JSON.stringify({ d: a.duration, p: a.pausedSec, pace: a.avgPace }));
});
t('pausing mid-interval preserves step, remaining time and completed laps', () => {
  const s = WS.createSession(workout, { mode: 'timer', paces: trainingPaces(45), now: 0 });
  WS.start(s, 0); WS.tick(s, 600_500); WS.tick(s, 700_000);
  const idx = s.stepIndex, rem = WS.stepRemaining(s, 700_000).value, laps = s.laps.length;
  WS.pause(s, 700_000); WS.tick(s, 1_500_000);
  const r = JSON.parse(JSON.stringify(s)); // survives a reload while paused
  WS.resume(r, 1_500_000);
  ok(r.stepIndex === idx && Math.abs(WS.stepRemaining(r, 1_500_000).value - rem) < 0.01 && r.laps.length === laps);
});

console.log('Dynamic rescheduling');
const rsW = (id, date, type, title, dist) => ({ id, planId: 'p', date, type, title, status: 'planned', source: 'plan', estDistance: dist, estDuration: dist * 0.36, week: 2, steps: [{ kind: ['easy', 'recovery', 'long'].includes(type) ? 'steady' : 'work', label: title, measure: 'time', value: 1800, zone: type === 'intervals' ? 'interval' : type === 'tempo' ? 'tempo' : 'easy' }] });
const rsWeek = () => [rsW('mon', '2026-11-30', 'easy', 'Easy Run', 6000), rsW('tue', '2026-12-01', 'intervals', 'Intervals', 8000), rsW('thu', '2026-12-03', 'tempo', 'Tempo', 9000), rsW('sat', '2026-12-05', 'long', 'Long Run', 16000), rsW('sun', '2026-12-06', 'recovery', 'Recovery Run', 5000),
  rsW('n-tue', '2026-12-08', 'intervals', 'Intervals 2', 8500), rsW('n-thu', '2026-12-10', 'tempo', 'Tempo 2', 9500), rsW('n-sat', '2026-12-12', 'long', 'Long 2', 17000)];
const rsPlan = (days = [0, 1, 2, 3, 4, 5, 6]) => ({ paces: trainingPaces(45), assumedEasy: 380, inputs: { availability: { days, longRunDay: 6 } }, raceDate: '2027-03-01', weeks: [] });
const hardAdjacent = (list) => { const h = list.filter((x) => isRun(x) && x.status === 'planned' && isDemanding(x) && !x.adjustedReason).map((x) => x.date).sort(); return h.some((d, i) => i && diffDays(h[i - 1], d) < 2); };
t('acceptance: Tue intervals → Wed, dynamic reorganises tempo/long/recovery with no back-to-back hard days', () => {
  const ws = rsWeek();
  const p = planReschedule(ws, ws.find((x) => x.id === 'tue'), '2026-12-02', { plan: rsPlan(), today: '2026-11-30' });
  const after = applyUpdates(ws, p.updates);
  ok(after.find((x) => x.id === 'tue').date === '2026-12-02', 'intervals not on Wed');
  ok(!hardAdjacent(after), 'hard sessions adjacent: ' + after.filter((x) => isDemanding(x)).map((x) => x.title + '@' + x.date).join());
  ok(p.conflicts.before.length >= 1 && p.conflicts.after.length === 0, 'conflict not resolved');
  ok(p.weeks[0].after === p.weeks[0].before && p.weeks[0].qAfter === p.weeks[0].qBefore, 'mileage/quality not preserved');
  ok(p.moves.every((m) => startOfWeekT(m.from) === startOfWeekT(m.to)), 'moved across weeks');
  ok(p.moves.find((m) => m.w.id === 'sat')?.to === '2026-12-06' || p.moves.find((m) => m.w.id === 'sat')?.to === '2026-12-04' || !p.moves.find((m) => m.w.id === 'sat'), 'long run moved more than ±1 day');
  ok(p.updates.every((u) => u.type === 'rest' || u.steps === ws.find((x) => x.id === u.id)?.steps), 'workout content rewritten');
});
t('no-room case: shortens quality instead of stacking hard days (easy runs flex first)', () => {
  const ws = rsWeek().map((x) => (x.id === 'mon' ? { ...x, status: 'completed' } : x));
  const p = planReschedule(ws, ws.find((x) => x.id === 'tue'), '2026-12-02', { plan: rsPlan([1, 2, 3, 4, 6]), today: '2026-12-01' });
  const after = applyUpdates(ws, p.updates);
  ok(!hardAdjacent(after), 'still adjacent');
  ok(p.shortened.length + p.skipped.length >= 1, 'nothing shortened/skipped');
  const sh = p.shortened[0]; if (sh) ok(/shortened/i.test(sh.reason) && after.find((x) => x.id === sh.w.id).adjustedReason, 'shortening not explained');
  ok(after.find((x) => x.id === 'mon').date === '2026-11-30' && after.find((x) => x.id === 'mon').status === 'completed', 'completed workout touched');
});
t('repeated reschedules keep ids unique and remember the original date', () => {
  let ws = rsWeek();
  const p1 = planReschedule(ws, ws.find((x) => x.id === 'tue'), '2026-12-02', { plan: rsPlan(), today: '2026-11-30' });
  ws = applyUpdates(ws, p1.updates);
  const p2 = planReschedule(ws, ws.find((x) => x.id === 'tue'), '2026-12-03', { plan: rsPlan(), today: '2026-11-30' });
  ws = applyUpdates(ws, p2.updates);
  ok(new Set(ws.map((x) => x.id)).size === ws.length, 'duplicate ids');
  ok(ws.find((x) => x.id === 'tue').movedFrom === '2026-12-01', 'original date lost');
  ok(!hardAdjacent(ws), 'adjacent after second move');
});
t('next suitable day is offered for an unsafe manual move', () => {
  const ws = rsWeek().filter((x) => !x.id.startsWith('n-'));
  const d = nextSuitableDay(ws, ws.find((x) => x.id === 'tue'), '2026-12-02', { plan: rsPlan(), today: '2026-11-30' });
  ok(d && !ws.some((x) => isDemanding(x) && x.id !== 'tue' && Math.abs(diffDays(x.date, d)) <= 1), 'unsafe suggestion ' + d);
});

// ---- Voice Coach / music coexistence (browser APIs mocked) ----
console.log('Music & Voice Coach');
const spoken = []; let cancels = 0; let current = null; const sessionLog = [];
globalThis.window = globalThis;
globalThis.matchMedia = () => ({ matches: false });
const store = {}; globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } };
globalThis.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; } };
globalThis.speechSynthesis = { speak(u) { spoken.push(u.text); current = u; u.onstart && u.onstart(); }, cancel() { cancels++; current = null; }, get speaking() { return !!current; }, pending: false, paused: false, resume() {}, getVoices: () => [] };
let sessType = 'auto';
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5, audioSession: { get type() { return sessType; }, set type(v) { sessType = v; sessionLog.push(v); } } }, configurable: true });
const { audio, applyBaseSession, audioCapabilities } = await import('../js/services/audio-coach.js');
const { prefs: P } = await import('../js/core/storage.js');
const end = () => { const u = current; current = null; u && u.onend && u.onend(); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
t('between announcements the session is ambient (never interrupts music), never exclusive', () => {
  applyBaseSession();
  ok(sessType === 'ambient' && !sessionLog.some((x) => ['playback', 'play-and-record', 'auto'].includes(x)), sessionLog.join());
});
await (async () => {
  spoken.length = 0;
  audio.say('Interval 1 of 5.', { cat: 'transitions', prio: 3 });
  audio.say('Distance update.', { cat: 'pace', prio: 1 });
  await wait(100); const n1 = spoken.length;
  end(); await wait(100);
  t('announcements never overlap; lower priority waits its turn', () => ok(n1 === 1 && spoken.length === 2 && spoken[1] === 'Distance update.', spoken.join('|')));
  end(); await wait(400);
})();
await (async () => {
  spoken.length = 0; const c0 = cancels;
  audio.say('Time 10 minutes.', { cat: 'pace', prio: 1 });
  await wait(100);
  audio.say('Recovery period begins.', { cat: 'transitions', prio: 3 });
  const immediate = spoken.at(-1);
  await wait(250);
  t('higher priority interrupts a lower-priority message (with a gap so WebKit does not drop it)', () => ok(cancels === c0 + 1 && immediate === 'Time 10 minutes.' && spoken.at(-1) === 'Recovery period begins.', spoken.join('|')));
  end();
})();
t('every announcement outcome is logged, including skips', () => {
  P.set({ voice: false }); audio.say('Muted line', { cat: 'cues', prio: 2 }); P.set({ voice: true });
  const d = audio.diagnostics(); ok(d.log.some((e) => e.text === 'Muted line' && e.status === 'skipped'));
});
t('motivation is skipped when the coach is busy; disabled categories stay silent', () => {
  spoken.length = 0;
  audio.say('Interval 2 of 5.', { cat: 'transitions', prio: 3 });
  audio.say('Keep it up!', { cat: 'motivation', prio: 0 });
  end(); ok(spoken.length === 1, 'motivation queued');
  P.set({ voicePace: false }); audio.say('Increase your pace.', { cat: 'pace', prio: 2 }); ok(spoken.length === 1, 'disabled category spoke');
  P.set({ voicePace: true });
});
await (async () => {
  spoken.length = 0;
  audio.say('A', { cat: 'transitions', prio: 3 });
  audio.say('stale', { cat: 'cues', prio: 2, ttl: 5 });
  await wait(20); end();
  t('outdated queued messages are dropped instead of read late', () => ok(!spoken.includes('stale'), spoken.join()));
  await wait(350);
  P.set({ musicMode: 'duck' }); sessionLog.length = 0;
  audio.say('Duck test', { cat: 'transitions', prio: 3 });
  const during = sessType; await wait(100); end(); await wait(400);
  t('ducking (when supported) lowers music only during the announcement, then restores', () => ok(during === 'transient' && sessType === 'ambient', `${during} → ${sessType}`));
  P.set({ musicMode: 'pause' }); audio.say('Pause test', { cat: 'transitions', prio: 3 }); const during2 = sessType; await wait(100); end(); await wait(400);
  t('pause-music mode uses transient-solo only for the announcement', () => ok(during2 === 'transient-solo' && sessType === 'ambient'));
  P.set({ musicMode: 'pause' }); audio.say('X', { cat: 'transitions', prio: 3 }); audio.say('Y', { cat: 'cues', prio: 2 }); audio.stop();
  t('stopping (workout pause/discard) clears the queue and restores the base session', () => ok(sessType === 'ambient' && !current));
  P.set({ musicMode: 'over' }); sessionLog.length = 0;
  audio.say('Over test', { cat: 'transitions', prio: 3 }); const during3 = sessType; await wait(100); end(); await wait(400);
  t('default "over music" speaks with a mixing session (transient), never the default that pauses Spotify', () => ok(during3 === 'transient' && sessType === 'ambient' && !sessionLog.includes('auto'), `${during3} → ${sessType} ${sessionLog.join()}`));
  P.set({ mixAmbient: true }); audio.say('Quiet test', { cat: 'transitions', prio: 3 }); const during4 = sessType; await wait(100); end(); await wait(400); P.set({ mixAmbient: false });
  t('quiet mixing mode speaks as ambient', () => ok(during4 === 'ambient'));
  const saved = navigator.audioSession; delete navigator.audioSession;
  t('without the Audio Session API, ducking/pausing are reported unsupported (no false promises)', () => { const c = audioCapabilities(); ok(c.duck === 'no' && c.pause === 'no' && c.over === 'yes'); });
  navigator.audioSession = saved;
})();


console.log('\nTreadmill interval speed editing');
{
  const MI = 1609.344, mps = (mph) => (mph * MI) / 3600;
  const lap = (label, kind, zone, min, mph, tp) => ({ label, kind, zone, duration: min * 60, distance: Math.round(mps(mph) * min * 60), avgPace: (min * 60) / ((mps(mph) * min * 60) / 1000), tmAvgSpeed: mph, speedUnit: 'mph', treadmill: true, targetPace: tp });
  const tp8 = [8 * 60 / 1.609344 - 3, 8 * 60 / 1.609344 + 3], tp10 = [10 * 60 / 1.609344 - 5, 10 * 60 / 1.609344 + 5];
  const laps = [lap('Warm-up', 'warmup', 'easy', 10, 6.0, tp10), lap('Interval', 'work', 'interval', 5, 7.5, tp8), lap('Recovery', 'recover', 'easy', 3, 6.0, tp10), lap('Interval', 'work', 'interval', 5, 7.5, tp8), lap('Cool-down', 'cooldown', 'easy', 10, 6.0, tp10)];
  const dist = laps.reduce((a, l) => a + l.distance, 0), dur = laps.reduce((a, l) => a + l.duration, 0);
  const act = { id: 'a1', source: 'treadmill', mode: 'treadmill', date: '2026-11-20', duration: dur, distance: dist, avgPace: dur / (dist / 1000), laps, treadmill: { unit: 'mph', speedLog: [], avgSpeed: 6.4 }, fastestLap: null };
  t('5 min at 7.5 mph = 0.625 miles (Distance = Speed × minutes ÷ 60)', () => ok(Math.abs(distanceAt(7.5, 'mph', 300) / MI - 0.625) < 1e-9));
  t('treadmill activities are editable; GPS runs are not', () => ok(canEditSpeeds(act) && !canEditSpeeds({ ...act, source: 'live', mode: 'gps', treadmill: undefined })));
  const e1 = withSpeedEdits(act, { 3: { speed: 7.7, unit: 'mph' } });
  t('editing one interval changes only that interval’s distance', () => {
    ok(e1.laps.every((l, i) => i === 3 || (l.distance === laps[i].distance && l.tmAvgSpeed === laps[i].tmAvgSpeed && l.duration === laps[i].duration)), 'other laps changed');
    ok(Math.abs(e1.laps[3].distance - mps(7.7) * 300) < 1 && e1.laps[3].duration === 300);
  });
  t('total distance and average pace update by exactly the edited difference', () => {
    const d = Math.round(dist + mps(7.7) * 300 - laps[3].distance);
    ok(Math.abs(e1.distance - d) <= 1, `${e1.distance} vs ${d}`);
    ok(Math.abs(e1.avgPace - e1.duration / (e1.distance / 1000)) < 1e-6 && e1.duration === dur);
    ok(e1.treadmill.avgSpeed === averageSpeed(e1, 'mph'));
  });
  t('original speeds are kept for comparison and each interval can be reset', () => {
    ok(e1.laps[3].orig.tmAvgSpeed === 7.5 && recordedSpeed(e1.laps[3], 'mph') === 7.5 && e1.tmEdits.origDistance === dist);
    const back = withSpeedEdits(e1, {});
    ok(back.distance === dist && back.laps[3].tmAvgSpeed === 7.5 && !back.laps[3].orig && !back.tmEdits);
  });
  t('several intervals edited independently; re-editing later starts from the original record', () => {
    const e2 = withSpeedEdits(e1, { ...currentEdits(e1), 2: { speed: 5.8, unit: 'mph' }, 4: { speed: 5.5, unit: 'mph' } });
    ok(e2.laps[3].tmAvgSpeed === 7.7 && e2.laps[2].tmAvgSpeed === 5.8 && e2.laps[4].tmAvgSpeed === 5.5 && e2.laps[0].tmAvgSpeed === 6.0 && e2.laps[1].tmAvgSpeed === 7.5);
    ok(e2.laps[2].orig.tmAvgSpeed === 6.0 && e2.laps[3].orig.tmAvgSpeed === 7.5 && e2.tmEdits.origDistance === dist);
    const reset3 = withSpeedEdits(e2, { 2: currentEdits(e2)[2], 4: currentEdits(e2)[4] });
    ok(reset3.laps[3].tmAvgSpeed === 7.5 && reset3.laps[2].tmAvgSpeed === 5.8);
    const o = originalActivity(e2).laps; ok(o.every((l, i) => Object.keys(laps[i]).every((k) => l[k] === laps[i][k]) && !l.corrected && !l.orig), 'original not recoverable');
  });
  t('edits entered in km/h convert correctly', () => { const k = withSpeedEdits(act, { 1: { speed: 12.4, unit: 'kmh' } }); ok(Math.abs(k.laps[1].distance - (12.4 * 1000 / 3600) * 300) < 1 && recordedSpeed(k.laps[1], 'kmh') === 12.1); });
  t('setting a lap to its recorded speed is not an edit', () => { const n = withSpeedEdits(act, { 1: { speed: 7.5, unit: 'mph' } }); ok(!n.tmEdits && n.distance === dist); });
  t('prescribed target paces are never changed by edits', () => ok(e1.laps.every((l, i) => l.targetPace === laps[i].targetPace)));
  t('corrected laps feed treadmill trends (not GPS) — and one workout alone never suggests new paces', () => {
    const slow = withSpeedEdits(act, { 1: { speed: 6.6, unit: 'mph' }, 3: { speed: 6.6, unit: 'mph' } });
    const r = analyzeTrends({ activities: [slow], workouts: [], plan: { vdot: 45, paces: trainingPaces(45) }, today: '2026-12-01' });
    ok(!r.suggestion, 'suggested after one workout');
    ok(slow.laps[1].corrected && !slow.laps[1].estimated, 'corrected lap excluded from trends');
  });
  const st = stepSpeed({ kind: 'work', zone: 'interval', targetPace: tp8 }, { unit: 'mph' });
  t('recommended speed keeps the exact (unrounded) value for the prescribed pace', () => ok(Math.abs(st.exact - 7.5) < 0.05 && st.target === 7.5 && st.pace));
}


console.log('\nReturn from a long break');
{
  t('fitness loss follows the time-off curve (≈0 ≤5 d, ≈7 % at 4 wk, ≈12.5 % at 8 wk, ≤20 %)', () => {
    ok(baseFitnessLoss(5) === 0); near(baseFitnessLoss(28), 0.069, 0.002); near(baseFitnessLoss(56), 0.125, 0.002); ok(baseFitnessLoss(400) === 0.2);
    for (let d = 1; d < 200; d++) ok(baseFitnessLoss(d + 1) >= baseFitnessLoss(d), 'not monotonic');
  });
  t('gap counts from the last run, never from before the plan was activated', () => {
    const g = lastRunGap({ activities: [{ date: '2026-10-01', duration: 1800, type: 'easy' }, { date: '2026-11-01', duration: 1500, type: 'strength' }], workouts: [], plan: { activatedAt: '2026-09-01T10:00:00Z' }, today: TODAY });
    ok(g.lastRun === '2026-10-01' && g.days === 53, JSON.stringify(g));
    const n = lastRunGap({ activities: [], workouts: [], plan: { activatedAt: '2026-11-20T08:00:00Z' }, today: TODAY });
    ok(n.days === 3 && n.lastRun === null);
  });
  t('under a week: no adjustment', () => ok(!assessBreak({ days: BREAK_MIN_DAYS - 1, vdot: 45, today: TODAY }).needed));
  const r30 = assessBreak({ days: 30, reason: 'busy', activity: 'none', vdot: 45, today: TODAY });
  t('30 days, no exercise → ~7 % lower VDOT, 3-week ramp, 2 weeks easy-only', () => {
    near(r30.loss, 0.073, 0.003); near(r30.vdotAfter, 41.7, 0.15); ok(r30.ramp.join() === '0.5,0.7,0.8' || r30.ramp.join() === '0.5,0.6,0.8' || r30.ramp.length === 3, r30.ramp.join()); ok(r30.easyDays === 14);
  });
  t('staying active reduces the loss and shortens the rebuild', () => {
    const act = assessBreak({ days: 30, activity: 'regular', vdot: 45, today: TODAY });
    ok(act.loss < r30.loss * 0.6 && act.ramp.length < r30.ramp.length);
  });
  t('injury/illness or feeling rusty → longer, gentler rebuild and a medical caution', () => {
    const inj = assessBreak({ days: 30, reason: 'injury', vdot: 45, today: TODAY });
    ok(inj.ramp.length === r30.ramp.length + 1 && inj.easyDays === 21 && inj.warnings.length);
  });
  t('effort-based plans (no VDOT) still get the volume rebuild', () => { const e = assessBreak({ days: 40, vdot: null, today: TODAY }); ok(e.needed && e.vdotAfter === null && e.ramp.length >= 3); });
  t('race inside the rebuild window is flagged', () => ok(!!assessBreak({ days: 30, vdot: 45, today: TODAY, raceDate: addDays(TODAY, 20) }).raceNote));
  t('loss is capped and VDOT never drops below a floor', () => { const x = assessBreak({ days: 300, reason: 'illness', vdot: 30, today: TODAY }); ok(x.loss <= 0.2 && x.vdotAfter >= 20); });

  // Plan started 8 weeks ago; last run 30 days ago; return today.
  const start = addDays(TODAY, -56);
  const inp = base({ startDate: start });
  const normal = generatePlan(inp, { planId: 'p', today: TODAY });
  const adj = breakAdjustments(r30, { today: TODAY, gapStart: addDays(TODAY, -30) });
  const back = generatePlan({ ...inp, adjustments: adj }, { planId: 'p', today: TODAY });
  const weekOf = (pl, d) => pl.plan.weeks.find((w) => w.start <= d && w.end >= d);
  const runVol = (pl, wk) => pl.workouts.filter((w) => isRun(w) && w.week === wk.index && w.date >= TODAY).reduce((a, w) => a + w.estDistance, 0);
  const preBreak = weekOf(normal, addDays(TODAY, -35));
  t('rebuild weeks are well below the volume the plan would otherwise prescribe', () => {
    const w0n = weekOf(normal, addDays(TODAY, 7)), w0b = weekOf(back, addDays(TODAY, 7));
    ok(runVol(back, w0b) < runVol(normal, w0n) * 0.85, `${runVol(back, w0b)} vs ${runVol(normal, w0n)}`);
  });
  t('volume steps up week by week through the rebuild', () => {
    const v = [0, 7, 14].map((k) => runVol(back, weekOf(back, addDays(TODAY, k))));
    ok(v[0] <= v[1] * 1.05 && v[1] <= v[2] * 1.05, v.join(' → '));
  });
  t('progression is frozen during the break (rebuild is based on pre-break volume)', () => {
    const wk = weekOf(back, addDays(TODAY, 7));
    ok(wk.rebuild != null && runVol(back, wk) <= (preBreak.targetDist || runVol(normal, preBreak)) * 0.9 + 3000, `${runVol(back, wk)} vs pre ${preBreak.targetDist}`);
  });
  t('no hard sessions during the easy-only period', () => {
    const early = back.workouts.filter((w) => isRun(w) && w.date >= TODAY && w.date < addDays(TODAY, r30.easyDays));
    ok(early.length && early.every((w) => !isHard(w) && !['tempo', 'intervals', 'threshold', 'timetrial'].includes(w.type)), early.map((w) => w.type).join());
  });
  t('normal training resumes after the rebuild', () => {
    const after = back.workouts.filter((w) => isRun(w) && w.date >= addDays(TODAY, 35) && w.date < addDays(TODAY, 63));
    ok(after.some((w) => isHard(w)));
  });
  t('plan invariants still hold with a return adjustment', () => invariants(back.plan, back.workouts, { ...inp }));
}


console.log('\nSpotify playlist prompt');
{
  const p = playlistPrompt({ type: 'intervals', title: '6 × 800 m', estDuration: 48 * 60 });
  t('interval run matches the user’s template wording exactly', () => ok(p === 'I am going for a run. Build me a playlist of music to accompany & guide me. Make the music choice a mix of my favourite songs and new discoveries, but make it high-energy Hip-Hop and Rock. I want to run for 50 minutes. Make it an interval run. The tempo should be around 175 BPM, matched to my running pace.', p));
  t('easy runs are slower BPM than reps; strides variant named', () => {
    const e = playlistPrompt({ type: 'easy', title: 'Easy Run', estDuration: 1800 }), r = playlistPrompt({ type: 'reps', estDuration: 1800 }), s2 = playlistPrompt({ type: 'easy', title: 'Easy Run + Strides', estDuration: 1800 });
    ok(/155 BPM/.test(e) && /180 BPM/.test(r) && /strides/.test(s2) && /30 minutes/.test(e));
  });
  t('custom music style is used; non-runs get no prompt', () => {
    ok(/make it Metal and Drum & Bass\./.test(playlistPrompt({ type: 'long', estDuration: 5700 }, { genres: 'Metal and Drum & Bass' })));
    ok(playlistPrompt({ type: 'strength' }) === null && playlistPrompt({ type: 'mobility' }) === null && playlistPrompt({ type: 'rest' }) === null);
  });
}


console.log('\nFartlek tuning');
{
  const { fartlek, tuneFartlek } = await import('../js/engine/workouts.js');
  const fk = fartlek({ paces: trainingPaces(40) }, 6, 60, 60);
  const zones = (w, k) => flattenSteps(w.steps).filter((x) => x.kind === k).map((x) => x.zone);
  t('defaults leave the fartlek unchanged', () => ok(tuneFartlek(fk, {}) === fk));
  t('moderate surges use marathon pace; walk floats are walking', () => {
    const w = tuneFartlek(fk, { surge: 'moderate', float: 'walk' });
    ok(zones(w, 'work').every((z) => z === 'marathon') && zones(w, 'recover').every((z) => z === 'walk'));
    ok(flattenSteps(w.steps).filter((x) => x.kind === 'recover').every((x) => x.label === 'Walk'));
    ok(zones(fk, 'work').every((z) => z === 'fartlekOn'), 'original workout mutated');
  });
  t('easier settings give slower treadmill speeds', () => {
    const sp = (w) => WS.createSession(w, { mode: 'treadmill', paces: trainingPaces(40), now: 0, speedUnit: 'mph' }).steps;
    const a = sp(fk), b = sp(tuneFartlek(fk, { surge: 'relaxed', float: 'walk' }));
    const surgeA = a.find((x) => x.kind === 'work').speed.target, surgeB = b.find((x) => x.kind === 'work').speed.target;
    const floatB = b.find((x) => x.kind === 'recover').speed.target;
    ok(surgeB < surgeA - 0.3 && floatB <= 4, `${surgeA} → ${surgeB}, float ${floatB}`);
  });
  t('slowing one surge carries to later surges (and floats keep their own speed)', () => {
    const s = WS.createSession(fk, { mode: 'treadmill', paces: trainingPaces(40), now: 0, speedUnit: 'mph' });
    WS.setTreadmillSpeed(s, 0, s.steps[0].speed.target); WS.start(s, 0);
    const surgeIdx = s.steps.findIndex((x) => x.kind === 'work');
    let t0 = 0; for (let i = 0; i < surgeIdx; i++) t0 += s.steps[i].value * 1000;
    WS.tick(s, t0 + 500); ok(s.stepIndex === surgeIdx);
    const tgt = s.steps[surgeIdx].speed.target;
    WS.setTreadmillSpeed(s, t0 + 10_000, tgt - 0.8); // runner can't hold it
    WS.tick(s, t0 + 60_500); // float
    ok(s.tm.selected === s.steps[surgeIdx + 1].speed.target, 'float changed by surge adjustment');
    WS.tick(s, t0 + 120_500); // next surge
    ok(Math.abs(s.tm.selected - (tgt - 0.8)) < 0.01, `next surge ${s.tm.selected} vs ${tgt - 0.8}`);
    ok(WS.plannedSpeed(s, s.steps[surgeIdx + 2]) === s.tm.selected);
  });
}


console.log('\nCoach insights');
{
  const { buildInsights } = await import('../js/ui/insights.js');
  const { startOfWeek } = await import('../js/core/dates.js');
  const today = '2026-12-06';
  const workouts = [1, 2, 3, 4, 5].map((i) => ({ id: 'w' + i, date: addDays(today, -i), type: 'easy', status: 'planned', estDistance: 8000, estDuration: 2700 }));
  const ins = (adj) => buildInsights({ workouts, activities: [], today, plan: { inputs: { adjustments: adj }, weeks: [] } });
  t('“Hold the training load?” offers the hold, then confirms it once applied (no repeat button)', () => {
    ok(ins([]).some((x) => x.title === 'Hold the training load?' && x.action?.id === 'hold-volume'));
    const after = ins([{ type: 'hold', start: addDays(startOfWeek(today), 7) }]);
    ok(after.some((x) => x.title === 'Training load held' && !x.action) && !after.some((x) => x.title === 'Hold the training load?'));
  });
}


console.log('\nLong run vs race distance');
{
  const MI = 1609.344;
  const tenK = (fit, avail = {}) => gen(base({ fitness: { experience: 'beginner', frequency: 4, weeklyDist: 10 * MI, longestRun: 4 * MI, longestContinuousMin: 40, benchmarks: [{ dist: '5k', timeSec: 1500, date: '2026-11-01' }], ...fit }, goal: { type: '10k-improve', raceDate: addDays(TODAY, 84) }, availability: { ...base().availability, ...avail } }));
  const longest = (r) => Math.max(...r.workouts.filter((w) => isRun(w) && w.type !== 'race').map((w) => w.estDistance || 0));
  t('low-mileage 10K plan builds the long run past 10 km before race day', () => { const r = tenK({}); ok(longest(r) >= 10500, `${(longest(r) / MI).toFixed(1)} mi`); invariants(r.plan, r.workouts, base()); });
  t('when long-run-day time is too short for race distance, the plan says so', () => {
    const r = tenK({}, { weekendMin: 50 });
    ok(r.plan.warnings.some((w) => w.code === 'lrshort'));
    ok(!tenK({}).plan.warnings.some((w) => w.code === 'lrshort'));
  });
  t('plans record the engine version', () => ok(tenK({}).plan.engineVersion >= 2));
}


console.log('\nStrength sessions');
{
  const { buildStrengthSession } = await import('../js/engine/strength.js');
  const beg = buildStrengthSession({ equipment: ['none'], experience: 'beginner', minutes: 25 });
  const gym = buildStrengthSession({ equipment: ['gym'], experience: 'intermediate', minutes: 30 });
  t('every session includes a plyometric exercise', () => ok([beg, gym].every((x) => x.exercises.some((e) => e.focus === 'plyo'))));
  t('experienced runners with weights get heavy, low-rep lifts; beginners do not', () => {
    ok(gym.exercises.some((e) => /heavy/.test(e.presc)) && !beg.exercises.some((e) => /heavy/.test(e.presc)));
  });
  t('sessions fit the minutes available', () => ok(beg.estSec <= 25 * 60 * 1.05 && gym.estSec <= 30 * 60 * 1.05, `${beg.estSec} ${gym.estSec}`));
}
console.log('\nResearch-based plan limits');
{
  const MI = 1609.344;
  const { flattenSteps, stepDistance } = await import('../js/engine/workout-utils.js');
  const plans = [
    gen(base()),
    gen(base({ goal: { type: '10k-improve', raceDate: addDays(TODAY, 84) }, fitness: { ...base().fitness, weeklyDist: 20 * MI, longestRun: 6 * MI } })),
    gen(base({ goal: { type: '10k-improve', raceDate: addDays(TODAY, 84) }, availability: { daysPerWeek: 3, days: [2, 4, 6], longRunDay: 6, weekdayMin: 45, weekendMin: 60 } })),
  ];
  t('no run is >10 % longer than the longest run in the previous 30 days (Frandsen 2025)', () => {
    for (const r of plans) {
      const runs = r.workouts.filter((w) => isRun(w) && w.type !== 'race').sort((a, b) => (a.date < b.date ? -1 : 1));
      const hist = [{ date: addDays(TODAY, -1), d: r.plan.inputs?.fitness?.longestRun || 14000 }];
      for (const w of runs) {
        const prior = Math.max(...hist.filter((h) => h.date < w.date && diffDays(h.date, w.date) <= 30).map((h) => h.d));
        ok(w.estDistance <= prior * 1.1 + 50, `${w.date} ${w.type} ${w.estDistance} vs ${prior}`);
        hist.push({ date: w.date, d: w.estDistance });
      }
    }
  });
  t('hard running per session stays within Daniels limits (T 10 %, I 8 %, R 5 % of the week, with small floors)', () => {
    const cls = { threshold: 'T', tempo: 'T', half: 'T', '10k': 'T', fartlekOn: 'T', interval: 'I', '5k': 'I', hill: 'I', rep: 'R' };
    const lim = { T: [0.10, 2400], I: [0.08, 2000], R: [0.05, 1200] };
    for (const r of plans) for (const wk of r.plan.weeks.filter((x) => x.type === 'standard')) {
      const runs = r.workouts.filter((w) => w.week === wk.index && isRun(w));
      const vol = runs.reduce((a, w) => a + w.estDistance, 0);
      for (const w of runs.filter((x) => !['timetrial', 'assessment', 'race'].includes(x.type))) {
        const h = { T: 0, I: 0, R: 0 };
        for (const st of flattenSteps(w.steps || [])) if (cls[st.zone]) h[cls[st.zone]] += stepDistance(st, r.plan.paces, r.plan.assumedEasy);
        for (const c of ['T', 'I', 'R']) ok(h[c] <= Math.max(vol * lim[c][0], lim[c][1]) * 1.12, `${w.title}: ${c} ${Math.round(h[c])} of ${Math.round(vol)}`);
      }
    }
  });
  t('sessions fit the time available each day', () => {
    const r = plans[2];
    for (const w of r.workouts.filter((x) => isRun(x) && x.type !== 'race')) ok(w.estDuration - 600 <= ([0, 6].includes(weekday(w.date)) ? 60 : 45) * 60 * 1.05, `${w.date} ${w.title} ${Math.round(w.estDuration / 60)} min`);
  });
  t('every run starts and ends with a 5-minute walk, added on top (running not shortened)', () => {
    for (const r of plans) for (const w of r.workouts.filter((x) => isRun(x) && x.type !== 'runwalk')) {
      const f = w.steps[0], l = w.steps[w.steps.length - 1];
      ok(f.zone === 'walk' && f.value === 300 && l.zone === 'walk' && l.value === 300, `${w.title}: ${f.label} … ${l.label}`);
    }
    ok(plans.every((r) => r.workouts.filter((x) => isRun(x) && x.type !== 'runwalk').every((x) => x.steps.filter((st) => st.zone === 'walk' && st.kind !== 'recover').length === 2)));
    ok(plans.every((r) => r.workouts.filter((x) => isRun(x) && x.type !== 'runwalk').every((x) => !x.steps.some((st) => ['warmup', 'cooldown'].includes(st.kind) && st.zone !== 'walk'))), 'jog warm-up/cool-down still present');
  });
  t('“N × …” titles match the number of repetitions after trimming', () => {
    for (const r of plans) for (const w of r.workouts.filter((x) => /^\d+ ×/.test(x.title || ''))) {
      const blk = w.steps.find((x) => x.repeat && x.steps.some((y) => y.kind === 'work' && y.zone !== 'stride'));
      if (blk) ok(w.title.startsWith(`${blk.repeat} ×`), `${w.title} has ${blk.repeat} reps`);
    }
  });
  t('5K/10K plans taper over two weeks', () => ok(plans[1].plan.weeks.filter((w) => w.type === 'taper' || w.type === 'raceweek').length === 2));
}


console.log('\nPre-run stretches');
{
  const { withStretches, PRE_RUN_SEC } = await import('../js/engine/stretches.js');
  const run = { type: 'easy', title: 'Easy', estDuration: 1800, steps: [{ kind: 'steady', zone: 'easy', measure: 'time', value: 1800 }] };
  const s2 = withStretches(run);
  t('stretches go first as timed exercise steps (~6 min) and add their time', () => ok(s2.steps.slice(0, 7).every((x) => x.kind === 'exercise' && x.stretch) && s2.estDuration === 1800 + PRE_RUN_SEC && PRE_RUN_SEC >= 300 && PRE_RUN_SEC <= 420));
  t('not added twice, not added to strength/mobility', () => ok(withStretches(s2) === s2 && withStretches({ ...run, type: 'strength' }).steps.length === 1));
  t('stretch steps get no treadmill speed and count no distance', () => {
    const ses = WS.createSession(s2, { mode: 'treadmill', paces: trainingPaces(45), now: 0, speedUnit: 'mph' });
    ok(ses.steps.slice(0, 7).every((x) => !x.speed));
  });
}


console.log('\nCalendar feed (.ics)');
{
  globalThis.addEventListener ||= () => {}; globalThis.document ||= {}; document.addEventListener ||= () => {}; globalThis.history ||= {};
  const { buildIcs } = await import('../js/ui/ics.js');
  const r = gen(base());
  const ics = buildIcs({ plan: r.plan, workouts: r.workouts, today: TODAY, pastDays: 14 });
  t('every line ≤75 octets, CRLF line endings, balanced events (RFC 5545)', () => {
    const lines = ics.split('\r\n');
    ok(lines.every((l) => new TextEncoder().encode(l).length <= 75), 'long line');
    ok(!/[^\r]\n/.test(ics) && ics.endsWith('END:VCALENDAR\r\n'));
    ok((ics.match(/BEGIN:VEVENT/g) || []).length === (ics.match(/END:VEVENT/g) || []).length && /BEGIN:VEVENT/.test(ics));
  });
  t('unfolding restores the original text (multi-byte safe)', () => {
    const un = ics.replace(/\r\n /g, '');
    const w = r.workouts.find((x) => x.date >= TODAY && x.status === 'planned' && x.type !== 'rest');
    ok(un.includes(`UID:${w.id}@stride`) && un.includes(`SUMMARY:${w.title.replace(/[\\,;]/g, (m) => '\\' + m)}`));
  });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
