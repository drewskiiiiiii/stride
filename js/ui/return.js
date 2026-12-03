// "Welcome back" — rebuild the plan after a long break without running.
import { esc, icon, toast, openSheet, closeAllSheets, confirmDialog } from './dom.js';
import { store } from '../core/store.js';
import { todayISO, addDays, diffDays, fmtDate } from '../core/dates.js';
import { fmtPace, fmtPaceRange, fmtDist } from '../core/units.js';
import { assessBreak, BREAK_MIN_DAYS, BREAK_PROMPT_DAYS, BREAK_REASONS, BREAK_ACTIVITY } from '../engine/detraining.js';
import { showSummary } from './coach.js';

/** Gap to offer the rebuild for, or null. */
export function returnPrompt() {
  const plan = store.state.plan;
  if (!plan || plan.status !== 'active') return null;
  const g = store.breakGap();
  if (!g.from || g.days < BREAK_PROMPT_DAYS) return null;
  const m = store.state.meta;
  if (m.returnDismissed === g.from) return null;
  if (m.returnBreak && m.returnBreak.from === g.from) return null;
  return g;
}

/** Rebuild in progress (for the Today card), or null. */
export function activeRebuild() {
  const r = store.state.meta.returnBreak;
  const t = todayISO();
  if (!r || !store.state.plan || t > r.rebuildEnd) return null;
  const weeks = Math.round((diffDays(r.at, r.rebuildEnd) + 1) / 7);
  const week = Math.min(weeks, Math.floor(diffDays(r.at, t) / 7) + 1);
  const easyUntil = store.state.plan.inputs.adjustments?.find((a) => a.id === `${r.adjIds[0]}-easy`)?.end || null;
  return { ...r, week, weeks, easyUntil: easyUntil && easyUntil >= t ? easyUntil : null };
}

const opt = (group, key, title, sub, sel) => `<button class="opt ${sel ? 'sel' : ''}" data-${group}="${key}"><span class="radio"></span><span class="grow"><div class="ot">${title}</div>${sub ? `<div class="os">${sub}</div>` : ''}</span></button>`;

/** Open the flow. Optional `lastRun` pre-fills the date of the last run. */
export function openReturn({ manual = false } = {}) {
  const plan = store.state.plan;
  if (!plan) { toast('Create a plan first'); return; }
  const t = todayISO();
  const gap = store.breakGap();
  const st = { last: gap.from || addDays(t, -14), reason: 'busy', activity: 'none', feel: 'ok' };

  const s = openSheet(`
    <div class="sheet-head"><div><div class="small muted">Return to training</div><h2>${manual ? 'Returning after a break' : 'Welcome back'}</h2></div><button class="icon-btn" data-close>${icon('x', 'sm')}</button></div>
    <div data-r="body"></div>`, {
    cls: 'return-sheet',
    onMount: (el) => {
      const body = el.querySelector('[data-r="body"]');
      const ask = () => {
        const days = diffDays(st.last, t);
        body.innerHTML = `
          <p class="muted" style="margin-top:-4px">${gap.lastRun && !manual ? `Your last recorded run was <b>${esc(fmtDate(gap.lastRun, { weekday: 'short', month: 'short', day: 'numeric' }))}</b> — ${gap.days} days ago.` : 'Tell the coach about your time off.'} A few quick answers let Stride ease you back in safely instead of picking up where the plan left off.</p>
          <label class="field"><span class="lbl">Last day you ran</span><input class="input" type="date" data-f="last" max="${addDays(t, -1)}" value="${esc(st.last)}"></label>
          <div class="tiny muted" data-r="days" style="margin:-6px 0 12px">${days} days without running</div>
          <div class="field"><span class="lbl">Why the break?</span><div class="options">
            ${opt('reason', 'busy', 'Busy — work, family, life', '', st.reason === 'busy')}
            ${opt('reason', 'travel', 'Travel or deployment', '', st.reason === 'travel')}
            ${opt('reason', 'illness', 'Illness', 'Adds a longer easy period', st.reason === 'illness')}
            ${opt('reason', 'injury', 'Injury', 'Gentler rebuild; only return when pain-free', st.reason === 'injury')}
          </div></div>
          <div class="field"><span class="lbl">Did you stay active?</span><div class="options">
            ${opt('activity', 'none', BREAK_ACTIVITY.none.label, 'Full break from exercise', st.activity === 'none')}
            ${opt('activity', 'some', BREAK_ACTIVITY.some.label, 'A bit of exercise most weeks', st.activity === 'some')}
            ${opt('activity', 'regular', BREAK_ACTIVITY.regular.label, '3+ cardio sessions a week', st.activity === 'regular')}
          </div></div>
          <div class="field"><span class="lbl">How do you feel about running now?</span><div class="options">
            ${opt('feel', 'good', 'Ready to go', 'Fresh and keen', st.feel === 'good')}
            ${opt('feel', 'ok', 'Okay', '', st.feel === 'ok')}
            ${opt('feel', 'rusty', 'Rusty or unsure', 'Adds an extra easy week', st.feel === 'rusty')}
          </div></div>
          <button class="btn primary lg block" data-r="preview">See my rebuild plan</button>
          ${manual ? '' : `<button class="btn ghost block" style="margin-top:8px" data-r="logged">I’ve been running — just didn’t log it</button>`}`;
        const inp = body.querySelector('[data-f="last"]');
        inp.onchange = () => { if (inp.value) { st.last = inp.value; body.querySelector('[data-r="days"]').textContent = `${diffDays(st.last, t)} days without running`; } };
        for (const g of ['reason', 'activity', 'feel']) body.querySelectorAll(`[data-${g}]`).forEach((b) => b.onclick = () => { st[g] = b.dataset[g]; body.querySelectorAll(`[data-${g}]`).forEach((x) => x.classList.toggle('sel', x === b)); });
        body.querySelector('[data-r="preview"]').onclick = () => {
          const d = diffDays(st.last, t);
          if (!(d >= BREAK_MIN_DAYS)) { toast(`Under ${BREAK_MIN_DAYS} days off costs almost no fitness — just carry on with your plan.`, 4000); return; }
          preview();
        };
        const lg = body.querySelector('[data-r="logged"]');
        if (lg) lg.onclick = async () => { await store.dismissReturn(gap.from); s.close(); toast('Got it — no changes. Log or import those runs so your trends stay accurate.', 4200); };
      };

      const preview = () => {
        const days = diffDays(st.last, t);
        const res = assessBreak({ days, reason: st.reason, activity: st.activity, feel: st.feel, vdot: plan.vdot || null, today: t, raceDate: plan.raceDate || plan.goal?.raceDate || null, painNow: !!plan.inputs.injury?.painNow });
        const pv = store.previewReturn(res, { gapStart: st.last });
        const P = (k) => (pv.pacesBefore?.[k] && pv.paces?.[k] ? `<tr><td>${{ easy: 'Easy', threshold: 'Threshold', interval: 'Interval' }[k]}</td><td class="r muted">${esc(fmtPaceRange(pv.pacesBefore[k]))}</td><td class="r">→ <b>${esc(fmtPaceRange(pv.paces[k], { withUnit: true }))}</b></td></tr>` : '');
        const weeks = pv.weeks.map((w, i) => `<tr><td>${i === 0 ? 'This week' : `Week of ${esc(fmtDate(w.start, { month: 'short', day: 'numeric' }))}`}<div class="tiny muted">${w.rebuild != null ? `Rebuild · ${Math.round(w.rebuild * 100)}% of pre-break` : 'Back to normal progression'}${w.hard ? ` · ${w.hard} quality session${w.hard > 1 ? 's' : ''}` : ' · easy runs only'}</div></td><td class="r muted">${w.was != null ? fmtDist(w.was) : ''}</td><td class="r">→ <b>${fmtDist(w.vol)}</b></td></tr>`).join('');
        body.innerHTML = `
          <div class="stat-grid" style="grid-template-columns:repeat(3,1fr)">
            <div class="stat"><div class="v">${res.days}<small>days</small></div><div class="l">Without running</div></div>
            <div class="stat"><div class="v">${res.loss >= 0.005 ? `−${Math.round(res.loss * 100)}` : '~0'}<small>%</small></div><div class="l">Est. fitness change</div></div>
            <div class="stat"><div class="v">${res.ramp.length}<small>wk</small></div><div class="l">Rebuild</div></div>
          </div>
          ${res.warnings.map((w) => `<div class="notice warn">${icon('alert', 'sm')}<div>${esc(w)}</div></div>`).join('')}
          ${res.raceNote ? `<div class="notice warn">${icon('flag', 'sm')}<div>${esc(res.raceNote)}</div></div>` : ''}
          ${res.vdotAfter ? `<div class="section-title"><h2>Pace targets</h2><span class="small muted">VDOT ${Number(res.vdotBefore).toFixed(1)} → ${Number(res.vdotAfter).toFixed(1)}</span></div>
            <div class="card" style="padding:6px 10px"><table class="lap-table">${P('easy')}${P('threshold')}${P('interval')}</table></div>`
          : `<div class="notice">${icon('info', 'sm')}<div>Your plan uses effort (RPE) targets, so only the volume and session mix change. Run by feel — expect the same effort to feel harder at first.</div></div>`}
          <div class="section-title"><h2>Weekly distance</h2><span class="small muted">plan → rebuild</span></div>
          <div class="card" style="padding:6px 10px"><table class="lap-table">${weeks}</table></div>
          <ul class="small" style="padding-left:18px;margin:12px 0;line-height:1.5">${res.notes.slice(1).map((n) => `<li>${esc(n)}</li>`).join('')}
            ${pv.missed ? `<li>${pv.missed} unfinished run${pv.missed === 1 ? '' : 's'} from the break will be marked skipped — nothing is crammed into the coming days.</li>` : ''}
            <li>Fitness usually comes back faster than it was lost. Once your runs show it (3+ sessions), the coach will offer to raise your paces again.</li>
            ${res.retestAfter ? `<li>A fitness check is worth doing around ${esc(fmtDate(res.retestAfter, { month: 'short', day: 'numeric' }))} to reset paces accurately.</li>` : ''}</ul>
          <div class="btn-row"><button class="btn ghost" data-r="back">Back</button><button class="btn primary" data-r="apply">${icon('check', 'sm')} Apply rebuild</button></div>
          <p class="tiny muted center" style="margin-top:8px">Completed history isn’t changed. You can undo this from Today.</p>`;
        body.querySelector('[data-r="back"]').onclick = ask;
        body.querySelector('[data-r="apply"]').onclick = async (e) => {
          e.currentTarget.disabled = true;
          const summary = await store.applyReturn(res, { gapStart: st.last });
          s.close();
          setTimeout(() => showSummary(summary, { title: 'Welcome back — plan rebuilt' }), 250);
        };
        el.scrollTop = 0;
      };
      ask();
    },
  });
}

export async function undoReturn() {
  const ok = await confirmDialog({ title: 'Undo the break rebuild?', body: 'Your previous paces and weekly plan will be restored. Runs you’ve completed since are kept.', confirm: 'Undo rebuild' });
  if (!ok) return;
  const r = await store.undoReturn();
  closeAllSheets();
  if (r.ok) { toast('Rebuild undone'); setTimeout(() => showSummary(r.summary), 250); } else toast(r.reason);
}
