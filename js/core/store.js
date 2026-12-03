// Application state + persistence. UI modules read `store.state` and call store methods;
// every mutation is written to IndexedDB before the UI re-renders.

import { db } from './db.js';
import { todayISO, addDays } from './dates.js';
import { generatePlan } from '../engine/training-engine.js';
import { trainingPaces, vdotFromRace } from '../engine/vdot.js';
import { mergeRegenerated, benchmarkVdot } from '../engine/adjustments.js';
import { estimateWorkout, isRun } from '../engine/workout-utils.js';
import { BENCHMARK_DIST } from '../engine/assessment.js';
import { effectivePaces } from '../engine/performance.js';
import { summarizeChanges } from '../engine/scheduler.js';
import { lastRunGap, breakAdjustments } from '../engine/detraining.js';
import { migrateState, SCHEMA_VERSION, validateBackup, mergeBackup } from './migrate.js';

const listeners = new Set();
const clone = (o) => JSON.parse(JSON.stringify(o));

export const store = {
  state: { loaded: false, profile: null, plan: null, plans: [], workouts: [], activities: [], meta: { vdotHistory: [], races: [], checkins: {}, changeLog: [], paceDecisions: {} } },

  subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  emit() { listeners.forEach((fn) => fn(this.state)); },
  today() { return todayISO(); },

  async load() {
    await migrateState(db);
    const [profile, plans, activities, vdotHistory, races, checkins, changeLog, paceDecisions] = await Promise.all([
      db.get('profile', 'main'), db.all('plans'), db.all('activities'), db.get('meta', 'vdotHistory'), db.get('meta', 'races'),
      db.get('meta', 'checkins'), db.get('meta', 'changeLog'), db.get('meta', 'paceDecisions'),
    ]);
    const undo = await db.get('meta', 'undo');
    const returnBreak = await db.get('meta', 'returnBreak');
    const returnDismissed = await db.get('meta', 'returnDismissed');
    const plan = plans.find((p) => p.status === 'active') || null;
    const workouts = plan ? await db.byIndex('workouts', 'planId', plan.id) : [];
    workouts.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    activities.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.startedAt || 0) - (a.startedAt || 0)));
    Object.assign(this.state, { loaded: true, profile: profile || null, plan, plans, workouts, activities, meta: { vdotHistory: vdotHistory || [], races: races || [], checkins: checkins || {}, changeLog: changeLog || [], paceDecisions: paceDecisions || {}, undo: undo || null, returnBreak: returnBreak || null, returnDismissed: returnDismissed || null } });
    this.emit();
  },

  async saveProfile(profile) {
    this.state.profile = profile;
    await db.put('profile', profile, 'main');
    this.emit();
  },

  /** Generate (without saving) a plan from profile inputs. */
  preview(inputs, planId) {
    const id = planId || `plan-${Date.now().toString(36)}`;
    const res = generatePlan(inputs, { planId: id, today: this.today() });
    res.plan.inputs = clone(inputs);
    return res;
  },

  async activate(preview, { name } = {}) {
    const now = new Date().toISOString();
    if (this.state.plan) {
      const old = { ...this.state.plan, status: 'archived', archivedAt: now };
      await db.put('plans', old);
      // Future, untouched workouts of the archived plan are removed; history is kept.
      const today = this.today();
      const drop = this.state.workouts.filter((w) => w.date >= today && w.status === 'planned' && w.source !== 'user').map((w) => w.id);
      await db.deleteMany('workouts', drop);
    }
    const plan = { ...preview.plan, status: 'active', createdAt: now, activatedAt: now, name: name || preview.plan.goal.label };
    await db.put('plans', plan);
    await db.putMany('workouts', preview.workouts);
    if (plan.vdot) await this.addVdotHistory(plan.vdot, 'plan', true);
    await this.load();
  },

  async archivePlan() {
    if (!this.state.plan) return;
    await db.put('plans', { ...this.state.plan, status: 'archived', archivedAt: new Date().toISOString() });
    await this.load();
  },

  async deleteArchived(planId) {
    const ws = await db.byIndex('workouts', 'planId', planId);
    await db.deleteMany('workouts', ws.map((w) => w.id));
    await db.delete('plans', planId);
    await this.load();
  },

  async archivedWorkouts(planId) { return db.byIndex('workouts', 'planId', planId); },

  workoutsOn(date) { return this.state.workouts.filter((w) => w.date === date && w.status !== 'replaced'); },
  workout(id) { return this.state.workouts.find((w) => w.id === id) || null; },

  async putWorkouts(list) {
    await db.putMany('workouts', list);
    const map = new Map(this.state.workouts.map((w) => [w.id, w]));
    list.forEach((w) => map.set(w.id, w));
    this.state.workouts = [...map.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    this.emit();
  },

  async removeWorkout(id) {
    await db.delete('workouts', id);
    this.state.workouts = this.state.workouts.filter((w) => w.id !== id);
    this.emit();
  },

  /**
   * Regenerate the active plan's future workouts after an inputs change.
   * mutate(inputs) edits a copy of the plan inputs. History and completed work are preserved.
   */
  async regenerate(mutate, { fromDate } = {}) {
    const plan = this.state.plan;
    if (!plan) return null;
    const inputs = clone(plan.inputs);
    mutate(inputs);
    const from = fromDate || this.today();
    const res = generatePlan(inputs, { planId: plan.id, today: this.today() });
    const merged = mergeRegenerated(this.state.workouts, res.workouts, from);
    const newPlan = { ...res.plan, inputs, status: 'active', createdAt: plan.createdAt, activatedAt: plan.activatedAt, name: plan.name, version: (plan.version || 1) + 1, updatedAt: new Date().toISOString(), paceOffsets: plan.paceOffsets || {} };
    if (newPlan.vdot && Object.keys(newPlan.paceOffsets).length) {
      newPlan.paces = effectivePaces(newPlan.vdot, newPlan.paceOffsets);
      merged.workouts = merged.workouts.map((w) => (w.date >= from && w.status === 'planned' && w.steps?.length && isRun(w) ? { ...w, ...pick(estimateWorkout(w.steps, newPlan.paces, newPlan.assumedEasy)) } : w));
    }
    const before = this.state.workouts;
    await db.put('plans', newPlan);
    await db.deleteMany('workouts', merged.removedIds);
    await db.putMany('workouts', merged.workouts.filter((w) => w.date >= from || w.status !== 'planned'));
    this.state.plan = newPlan;
    this.state.workouts = merged.workouts;
    this.state.meta.undo = null; db.put('meta', null, 'undo');
    this.lastSummary = summarizeChanges(before, merged.workouts, { beforePlan: plan, afterPlan: newPlan, today: this.today(), title: 'Plan updated', reason: '' });
    this.emit();
    return newPlan;
  },

  /**
   * Apply a change-set and record a summary of what changed and why.
   * change: { updates?: [workout], adjustments?: [adj], title, reason }
   */
  async applyChange(change) {
    const before = this.state.workouts.slice();
    const beforePlan = this.state.plan;
    if (change.updates?.length && !change.adjustments?.length) {
      // undo snapshot: previous versions of every touched workout (null = newly created)
      const prev = change.updates.map((u) => ({ id: u.id, was: before.find((x) => x.id === u.id) || null }));
      const undo = { title: change.title, at: new Date().toISOString(), prev };
      this.state.meta.undo = undo;
      await db.put('meta', undo, 'undo');
    } else if (change.adjustments?.length) { this.state.meta.undo = null; await db.put('meta', null, 'undo'); }
    if (change.updates?.length) await this.putWorkouts(change.updates);
    if (change.adjustments?.length) {
      await this.regenerate((inputs) => { inputs.adjustments = [...(inputs.adjustments || []), ...change.adjustments.map((a, i) => ({ id: a.id || `adj-${Date.now().toString(36)}${i}`, ...a }))]; });
    }
    const summary = summarizeChanges(before, this.state.workouts, { beforePlan, afterPlan: this.state.plan, today: this.today(), title: change.title, reason: change.reason, dropNote: !!change.adjustments?.length });
    await this.logChange(summary);
    return summary;
  },

  /** Regenerate with a mutation and log the result as a change. */
  async regenerateWithSummary(mutate, { title, reason }) {
    const before = this.state.workouts.slice();
    const beforePlan = this.state.plan;
    await this.regenerate(mutate);
    const summary = summarizeChanges(before, this.state.workouts, { beforePlan, afterPlan: this.state.plan, today: this.today(), title, reason, dropNote: true });
    await this.logChange(summary);
    return summary;
  },

  canUndo() { return !!this.state.meta.undo; },

  // ---------------------------------------------------------------- return from a long break
  /** Days since the last run (see engine/detraining.js). */
  breakGap() {
    return lastRunGap({ activities: this.state.activities, workouts: this.state.workouts, plan: this.state.plan, today: this.today() });
  },

  /** Planned runs in the gap that were never done (they'll be marked skipped, never crammed in). */
  _gapMissed(gapStart) {
    const t = this.today();
    return this.state.workouts.filter((w) => w.status === 'planned' && w.date > gapStart && w.date < t);
  },

  /** Dry run: what the plan looks like with the rebuild applied (nothing is saved). */
  previewReturn(res, { gapStart }) {
    const plan = this.state.plan;
    const inputs = clone(plan.inputs);
    inputs.adjustments = [...(inputs.adjustments || []), ...breakAdjustments(res, { today: this.today(), gapStart })];
    if (res.vdotAfter) inputs.vdotOverride = res.vdotAfter;
    const before = generatePlan(clone(plan.inputs), { planId: plan.id, today: this.today() });
    const after = generatePlan(inputs, { planId: plan.id, today: this.today() });
    const t = this.today();
    const weekVol = (g, wk) => g.workouts.filter((w) => isRun(w) && w.week === wk.index && w.date >= t).reduce((a, w) => a + (w.estDistance || 0), 0);
    const weeks = after.plan.weeks.filter((w) => w.end >= t).slice(0, res.ramp.length + 1).map((wk) => {
      const bw = before.plan.weeks.find((x) => x.start === wk.start);
      return { start: wk.start, rebuild: wk.rebuild ?? null, vol: weekVol(after, wk), was: bw ? weekVol(before, bw) : null, hard: after.workouts.filter((w) => w.week === wk.index && w.date >= t && w.quality).length };
    });
    return { weeks, paces: after.plan.paces, pacesBefore: plan.paces, missed: this._gapMissed(gapStart).length };
  },

  /** Apply the rebuild: lower paces (if any), ramp volume, easy-only period, clear the gap's missed runs. */
  async applyReturn(res, { gapStart }) {
    const plan = this.state.plan;
    const t = this.today();
    const before = this.state.workouts.slice();
    const adj = breakAdjustments(res, { today: t, gapStart, id: `ret-${t}-${Date.now().toString(36)}` });
    const missed = this._gapMissed(gapStart);
    const skipped = missed.map((w) => ({ id: w.id, was: w }));
    if (missed.length) await this.putWorkouts(missed.map((w) => ({ ...w, status: 'skipped', skipReason: 'break', missedHandled: true })));
    const hadOverride = Object.prototype.hasOwnProperty.call(plan.inputs, 'vdotOverride');
    const record = { at: t, from: gapStart, days: res.days, loss: res.loss, reason: res.reason, activity: res.activity, adjIds: adj.map((a) => a.id), vdotBefore: plan.vdot ?? null, vdotAfter: res.vdotAfter, hadOverride, prevOverride: plan.inputs.vdotOverride ?? null, skipped, rebuildEnd: res.rebuildEnd, retestAfter: res.retestAfter };
    await this.regenerate((inputs) => {
      inputs.adjustments = [...(inputs.adjustments || []), ...adj];
      if (res.vdotAfter) inputs.vdotOverride = res.vdotAfter;
    });
    if (res.vdotAfter && res.vdotAfter !== record.vdotBefore) await this.addVdotHistory(res.vdotAfter, 'break');
    this.state.meta.returnBreak = record;
    await db.put('meta', record, 'returnBreak');
    const summary = summarizeChanges(before, this.state.workouts, { beforePlan: plan, afterPlan: this.state.plan, today: t, title: `Welcome back — ${res.days}-day break`, reason: res.notes.join(' '), dropNote: true });
    await this.logChange(summary);
    this.emit();
    return summary;
  },

  /** Undo the most recent return-from-break rebuild (only while it is still in progress). */
  async undoReturn() {
    const r = this.state.meta.returnBreak;
    if (!r) return { ok: false, reason: 'No break adjustment to undo.' };
    const before = this.state.workouts.slice();
    const beforePlan = this.state.plan;
    await this.regenerate((inputs) => {
      inputs.adjustments = (inputs.adjustments || []).filter((a) => !r.adjIds.includes(a.id));
      if (r.hadOverride) inputs.vdotOverride = r.prevOverride; else delete inputs.vdotOverride;
    });
    const cur = new Map(this.state.workouts.map((w) => [w.id, w]));
    const restore = r.skipped.filter((p) => cur.get(p.id)?.status === 'skipped' && cur.get(p.id)?.skipReason === 'break').map((p) => p.was);
    if (restore.length) await this.putWorkouts(restore);
    if (r.vdotAfter && r.vdotBefore) await this.addVdotHistory(r.vdotBefore, 'break-undo');
    this.state.meta.returnBreak = null;
    await db.put('meta', null, 'returnBreak');
    // don't nag again for this same gap
    this.state.meta.returnDismissed = r.from;
    await db.put('meta', r.from, 'returnDismissed');
    const summary = summarizeChanges(before, this.state.workouts, { beforePlan, afterPlan: this.state.plan, today: this.today(), title: 'Undone: return-from-break rebuild', reason: 'Your previous paces and plan were restored.' });
    await this.logChange(summary);
    this.emit();
    return { ok: true, summary };
  },

  /** "Not now" / "I've been running, just not logging": hide the prompt for this gap. */
  async dismissReturn(from) {
    this.state.meta.returnDismissed = from;
    await db.put('meta', from, 'returnDismissed');
    this.emit();
  },

  /** Revert the most recent schedule change (moves, reschedules, missed/check-in adjustments). */
  async undoLast() {
    const u = this.state.meta.undo;
    if (!u) return { ok: false, reason: 'Nothing to undo.' };
    const cur = new Map(this.state.workouts.map((w) => [w.id, w]));
    const blocked = u.prev.filter((p) => cur.get(p.id)?.status === 'completed' && p.was?.status !== 'completed');
    if (blocked.length) return { ok: false, reason: `Can’t undo: ${blocked.map((b) => cur.get(b.id).title).join(', ')} has since been completed. Completed history is never rewritten.` };
    const before = this.state.workouts.slice();
    const restore = u.prev.filter((p) => p.was).map((p) => p.was);
    const remove = u.prev.filter((p) => !p.was).map((p) => p.id);
    if (remove.length) { await db.deleteMany('workouts', remove); this.state.workouts = this.state.workouts.filter((w) => !remove.includes(w.id)); }
    if (restore.length) await this.putWorkouts(restore);
    this.state.meta.undo = null;
    await db.put('meta', null, 'undo');
    const summary = summarizeChanges(before, this.state.workouts, { beforePlan: this.state.plan, afterPlan: this.state.plan, today: this.today(), title: `Undone: ${u.title}`, reason: 'Your previous schedule was restored exactly as it was.' });
    await this.logChange(summary);
    this.emit();
    return { ok: true, summary };
  },

  async logChange(summary) {
    const slim = { ...summary, moved: summary.moved.map((m) => ({ title: m.w.title, from: m.from, to: m.to })), removed: summary.removed.map((w) => ({ title: w.title, date: w.date })), added: summary.added.map((w) => ({ title: w.title, date: w.date })), modified: summary.modified.map((m) => ({ title: m.w.title, date: m.w.date })) };
    const log = [slim, ...(this.state.meta.changeLog || [])].slice(0, 60);
    this.state.meta.changeLog = log;
    await db.put('meta', log, 'changeLog');
  },

  async saveCheckin(date, checkin) {
    const c = { ...(this.state.meta.checkins || {}), [date]: checkin };
    this.state.meta.checkins = c;
    await db.put('meta', c, 'checkins');
    this.emit();
  },

  async recordPaceDecision(key, accepted) {
    const d = { ...(this.state.meta.paceDecisions || {}), [key]: { accepted, at: this.today() } };
    this.state.meta.paceDecisions = d;
    await db.put('meta', d, 'paceDecisions');
  },

  /** Accept an adaptive pace suggestion (overall VDOT or per-zone offsets). */
  async applyPaceSuggestion(sug) {
    if (sug.type === 'vdot') await this.setVdot(sug.newVdot, 'performance');
    else await this.setPaceOffsets(sug.newOffsets);
    await this.recordPaceDecision(sug.key, true);
  },

  async setPaceOffsets(offsets) {
    const plan = this.state.plan;
    if (!plan?.vdot) return;
    const paces = effectivePaces(plan.vdot, offsets);
    const newPlan = { ...plan, paces, paceOffsets: offsets, assumedEasy: (paces.easy[0] + paces.easy[1]) / 2 };
    await db.put('plans', newPlan);
    this.state.plan = newPlan;
    await this.refreshEstimates();
  },

  async refreshEstimates() {
    const plan = this.state.plan;
    const today = this.today();
    const updated = this.state.workouts.filter((w) => w.date >= today && w.status === 'planned' && w.steps?.length && isRun(w)).map((w) => ({ ...w, ...pick(estimateWorkout(w.steps, plan.paces, plan.assumedEasy)) }));
    await this.putWorkouts(updated);
  },

  /** Update training paces without restructuring the plan. A new fitness score resets per-zone offsets. */
  async setVdot(vdot, source = 'manual') {
    const plan = this.state.plan;
    if (!plan) return;
    const paces = trainingPaces(vdot);
    const inputs = { ...plan.inputs, vdotOverride: vdot };
    const newPlan = { ...plan, vdot, paces, paceOffsets: {}, paceConfidence: 'high', inputs, assumedEasy: (paces.easy[0] + paces.easy[1]) / 2 };
    await db.put('plans', newPlan);
    this.state.plan = newPlan;
    const today = this.today();
    const updated = this.state.workouts.filter((w) => w.date >= today && w.status === 'planned' && w.steps?.length && isRun(w)).map((w) => {
      const est = estimateWorkout(w.steps, paces, newPlan.assumedEasy);
      return { ...w, estDistance: est.distance, estDuration: est.duration };
    });
    await this.putWorkouts(updated);
    await this.addVdotHistory(vdot, source);
  },

  async addVdotHistory(vdot, source, quiet) {
    const h = this.state.meta.vdotHistory.slice();
    const date = this.today();
    const last = h[h.length - 1];
    if (last && last.date === date) h[h.length - 1] = { date, vdot, source };
    else h.push({ date, vdot, source });
    this.state.meta.vdotHistory = h;
    await db.put('meta', h, 'vdotHistory');
    if (!quiet) this.emit();
  },

  async saveActivity(act) {
    // duplicate guard: the same live session (same id) or an identical manual entry is saved once
    const dup = this.state.activities.find((a) => a.id !== act.id && a.date === act.date && a.startedAt === act.startedAt && Math.abs((a.distance || 0) - (act.distance || 0)) < 5 && a.duration === act.duration);
    if (dup) return { suggestion: null, duplicate: true };
    await db.put('activities', act);
    const i = this.state.activities.findIndex((a) => a.id === act.id);
    if (i >= 0) this.state.activities[i] = act; else this.state.activities.unshift(act);
    this.state.activities.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : (b.startedAt || 0) - (a.startedAt || 0)));
    let suggestion = null;
    if (act.workoutId) {
      const w = this.workout(act.workoutId);
      if (w) {
        await this.putWorkouts([{ ...w, status: 'completed', activityId: act.id, completedAt: act.finishedAt || Date.now() }]);
        const b = benchmarkVdot(w, act);
        if (b && this.state.plan) suggestion = { ...b, current: this.state.plan.vdot };
      }
    }
    this.emit();
    return { suggestion };
  },

  /**
   * Save corrections to a recorded activity (e.g. edited treadmill interval speeds).
   * Only the activity record changes: the plan, prescribed paces and workout status are untouched,
   * and no pace/VDOT suggestion is triggered — corrected data feeds longer-term trends only.
   */
  async updateActivity(act) {
    const i = this.state.activities.findIndex((a) => a.id === act.id);
    if (i < 0) return { ok: false, reason: 'Activity not found' };
    await db.put('activities', act);
    this.state.activities[i] = act;
    this.emit();
    return { ok: true };
  },

  async deleteActivity(id) {
    const act = this.state.activities.find((a) => a.id === id);
    await db.delete('activities', id);
    this.state.activities = this.state.activities.filter((a) => a.id !== id);
    if (act?.workoutId) {
      const w = this.workout(act.workoutId);
      if (w && w.activityId === id) await this.putWorkouts([{ ...w, status: 'planned', activityId: null }]);
    }
    this.emit();
  },

  async saveRaces(races) {
    this.state.meta.races = races;
    await db.put('meta', races, 'races');
    this.emit();
  },

  /** Personal records from activities, manual race results and onboarding benchmarks. */
  personalRecords() {
    const out = {};
    const consider = (key, timeSec, date, source) => {
      if (!timeSec) return;
      if (!out[key] || timeSec < out[key].timeSec) out[key] = { timeSec, date, source };
    };
    const bench = this.state.profile?.inputs?.fitness?.benchmarks || [];
    bench.forEach((b) => consider(b.dist, b.timeSec, b.date, 'Benchmark'));
    (this.state.meta.races || []).forEach((r) => consider(r.dist, r.timeSec, r.date, r.name || 'Race'));
    for (const a of this.state.activities) {
      if (a.distanceEstimated) continue;
      for (const [key, d] of Object.entries(BENCHMARK_DIST)) {
        if (key === '3k') continue;
        const lap = (a.laps || []).find((l) => l.kind === 'work' && l.distance >= d * 0.995 && l.distance <= d * 1.04);
        if (lap) consider(key, lap.duration * (d / lap.distance), a.date, a.title);
        else if (a.distance >= d * 0.995 && a.distance <= d * 1.03) consider(key, a.duration * (d / a.distance), a.date, a.title);
      }
    }
    const runs = this.state.activities.filter((a) => a.distance > 0 && a.type !== 'strength' && a.type !== 'mobility');
    const longest = runs.reduce((m, a) => (!m || a.distance > m.distance ? a : m), null);
    const fastest = runs.filter((a) => a.distance >= 1600 && a.avgPace && !a.distanceEstimated).reduce((m, a) => (!m || a.avgPace < m.avgPace ? a : m), null);
    return { races: out, longest, fastest };
  },

  async exportData() { const d = await db.exportAll(); d.schemaVersion = SCHEMA_VERSION; d.appVersion = '2.0.0'; return d; },
  validateBackup(data) { return validateBackup(data, this.state); },
  async importData(data, { mode = 'replace' } = {}) {
    if (mode === 'merge') await mergeBackup(db, data, this.state);
    else await db.importAll(data);
    await this.load();
  },
  async resetAll() { await db.clearAll(); await this.load(); },
};

function pick(e) { return { estDistance: e.distance, estDuration: e.duration }; }

export { vdotFromRace, addDays };
