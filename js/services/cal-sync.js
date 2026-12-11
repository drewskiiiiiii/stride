// Calendar subscription sync: publishes the plan as an .ics file in a secret GitHub Gist so
// TickTick (or any calendar app) can subscribe to a fixed URL and pick up changes on its own.
// Stride has no server; the Gist is the only place it can publish to.
import { store } from '../core/store.js';
import { prefs } from '../core/storage.js';
import { todayISO } from '../core/dates.js';
import { buildIcs } from '../ui/ics.js';

const TOKEN_KEY = 'stride.ghToken'; // kept out of prefs so it never lands in a backup file
const FILE = 'stride.ics';
const API = 'https://api.github.com/gists';

const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

export const calSync = {
  token: () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } },
  connected() { return !!this.token(); },
  url: () => prefs.get().calSyncUrl || '',
  status: () => ({ at: prefs.get().calSyncAt || null, error: prefs.get().calSyncError || null }),

  /** Build the feed; `stamp` fixed so unchanged plans hash the same. */
  feed(now = new Date()) {
    const s = store.state;
    return buildIcs({ plan: s.plan, workouts: s.workouts, today: todayISO(), pastDays: 14, now, name: 'Stride runs' });
  },

  async connect(token) {
    try { localStorage.setItem(TOKEN_KEY, token.trim()); } catch { /* ignore */ }
    prefs.set({ calSyncHash: null, calSyncError: null });
    return this.sync({ force: true });
  },

  async disconnect({ deleteGist = false } = {}) {
    const id = prefs.get().calSyncGist, tok = this.token();
    if (deleteGist && id && tok) await fetch(`${API}/${id}`, { method: 'DELETE', headers: this.headers(tok) }).catch(() => {});
    try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
    prefs.set({ calSyncGist: null, calSyncUrl: null, calSyncHash: null, calSyncAt: null, calSyncError: null });
  },

  headers: (tok) => ({ Authorization: `Bearer ${tok}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json' }),

  /** Publish if the plan changed since the last successful sync. Returns { ok, skipped?, error? }. */
  async sync({ force = false } = {}) {
    const tok = this.token();
    if (!tok || !store.state.plan) return { ok: false, skipped: true };
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return { ok: false, skipped: true, error: 'offline' };
    const h = hash(this.feed(new Date(0)));
    const p = prefs.get();
    if (!force && p.calSyncGist && p.calSyncHash === h) return { ok: true, skipped: true };
    const body = { files: { [FILE]: { content: this.feed() } } };
    try {
      let res = p.calSyncGist ? await fetch(`${API}/${p.calSyncGist}`, { method: 'PATCH', headers: this.headers(tok), body: JSON.stringify(body) }) : null;
      if (!res || res.status === 404) { // first sync, or the Gist was deleted on GitHub
        res = await fetch(API, { method: 'POST', headers: this.headers(tok), body: JSON.stringify({ description: 'Stride running plan — calendar feed', public: false, ...body }) });
      }
      if (res.status === 401 || res.status === 403) throw new Error('GitHub rejected the token. Check it has “Gists: read and write” permission and hasn’t expired.');
      if (!res.ok) throw new Error(`GitHub error ${res.status}`);
      const g = await res.json();
      prefs.set({ calSyncGist: g.id, calSyncUrl: `https://gist.githubusercontent.com/${g.owner?.login}/${g.id}/raw/${FILE}`, calSyncHash: h, calSyncAt: Date.now(), calSyncError: null });
      return { ok: true };
    } catch (e) {
      const msg = e?.message?.startsWith('GitHub') ? e.message : 'Couldn’t reach GitHub — will retry when you’re online.';
      prefs.set({ calSyncError: msg });
      return { ok: false, error: msg };
    }
  },

  /** Keep the feed current: after any plan change (debounced), at start-up and when back online. */
  start() {
    let t = null;
    const later = (ms) => { clearTimeout(t); t = setTimeout(() => this.sync(), ms); };
    store.subscribe(() => this.connected() && later(8000));
    window.addEventListener('online', () => this.connected() && later(2000));
    if (this.connected()) later(3000);
  },
};
