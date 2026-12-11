// Profile → Calendar sync: publish the plan as a calendar link that TickTick subscribes to.
import { esc, icon, toast, openSheet, confirmDialog } from './dom.js';
import { calSync } from '../services/cal-sync.js';

const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };

export function calSyncSummary() {
  if (!calSync.connected()) return 'Off — let TickTick follow your plan automatically';
  const st = calSync.status();
  return st.error ? `Needs attention — ${st.error}` : st.at ? `On · updated ${ago(st.at)}` : 'On · waiting to publish';
}

export function openCalSync() {
  const body = () => {
    if (!calSync.connected()) return `
      <p class="small muted" style="margin-top:-4px">Stride publishes your plan as a private calendar link. Subscribe to it once in TickTick and it updates on its own whenever your plan changes — after runs, missed days or reschedules. TickTick re-checks the link on its own schedule, usually within a few hours.</p>
      <ol class="small" style="padding-left:20px;line-height:1.6">
        <li>Create a GitHub token: <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">github.com → Fine-grained token</a>. Name it “Stride”, pick an expiry, then under <b>Account permissions → Gists</b> choose <b>Read and write</b>. Nothing else is needed.</li>
        <li>Paste the token here and tap Connect.</li>
      </ol>
      <label class="field"><span class="lbl">GitHub token</span><input class="input" type="password" autocomplete="off" spellcheck="false" data-cs="token" placeholder="github_pat_…"></label>
      <button class="btn primary block" data-cs="connect">${icon('calendar', 'sm')} Connect</button>
      <p class="tiny muted" style="margin-top:10px">The token stays on this phone (it isn’t included in backups) and can only create and edit Gists. The calendar is a <b>secret</b> Gist: it isn’t listed anywhere, but anyone with the link can see your workout titles, dates and times.</p>`;
    const st = calSync.status();
    return `
      ${st.error ? `<div class="notice warn">${icon('alert', 'sm')}<div>${esc(st.error)}</div></div>` : ''}
      <label class="field"><span class="lbl">Your calendar link</span><input class="input" readonly data-cs="url" value="${esc(calSync.url() || 'Publishing…')}"></label>
      <div class="btn-row"><button class="btn primary" data-cs="copy" ${calSync.url() ? '' : 'disabled'}>${icon('copy', 'sm')} Copy link</button><button class="btn ghost" data-cs="sync">${icon('refresh', 'sm')} Update now</button></div>
      <div class="tiny muted" style="margin:8px 0 14px">${st.at ? `Last published ${ago(st.at)}.` : 'Not published yet.'} Updates automatically a few seconds after your plan changes.</div>
      <div class="section-title"><h2>Add it to TickTick (once)</h2></div>
      <ol class="small" style="padding-left:20px;line-height:1.6">
        <li>Copy the link above.</li>
        <li>In TickTick open <b>Settings → Calendar → Subscribe Calendar</b> (on the web: the <b>+</b> next to Calendars) and choose to add by <b>URL</b>.</li>
        <li>Paste the link and save. Your runs appear in TickTick’s calendar view and follow future changes.</li>
      </ol>
      <p class="tiny muted">If your phone’s TickTick app doesn’t offer “by URL”, do this once on ticktick.com — it syncs to the app.</p>
      <button class="btn ghost block" style="margin-top:14px" data-cs="disconnect">Turn off calendar sync</button>`;
  };
  const sh = openSheet(`<div class="sheet-head"><div><div class="small muted">TickTick & calendar apps</div><h2>Calendar sync</h2></div><button class="icon-btn" data-close>${icon('x', 'sm')}</button></div><div data-cs="body">${body()}</div>`, {
    onMount: (el) => {
      const bind = () => {
        const $ = (k) => el.querySelector(`[data-cs="${k}"]`);
        const redraw = () => { el.querySelector('[data-cs="body"]').innerHTML = body(); bind(); };
        if ($('connect')) $('connect').onclick = async (e) => {
          const tok = $('token').value.trim();
          if (tok.length < 20) { toast('Paste the full GitHub token'); return; }
          e.currentTarget.disabled = true; e.currentTarget.textContent = 'Connecting…';
          const r = await calSync.connect(tok);
          if (!r.ok) { await calSync.disconnect(); redraw(); toast(r.error || 'Couldn’t connect', 5000); return; }
          redraw(); toast('Connected — copy your link into TickTick');
        };
        if ($('copy')) $('copy').onclick = async () => {
          try { await navigator.clipboard.writeText(calSync.url()); toast('Link copied'); } catch { $('url').select(); toast('Link selected — tap Copy'); }
        };
        if ($('sync')) $('sync').onclick = async (e) => { e.currentTarget.disabled = true; const r = await calSync.sync({ force: true }); redraw(); toast(r.ok ? 'Calendar updated' : r.error || 'Couldn’t update'); };
        if ($('disconnect')) $('disconnect').onclick = async () => {
          const ok = await confirmDialog({ title: 'Turn off calendar sync?', body: 'Stride stops publishing and forgets the token. The Gist is deleted, so remove the subscription from TickTick too.', confirm: 'Turn off', danger: true });
          if (!ok) return;
          await calSync.disconnect({ deleteGist: true }); redraw(); toast('Calendar sync turned off');
        };
      };
      bind();
    },
  });
  return sh;
}
