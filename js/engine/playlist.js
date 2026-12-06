// Spotify AI-playlist prompt for a run, in the user's own template wording.
// BPM ≈ typical running cadence for the effort, so the beat can carry the pace.
const KIND = {
  recovery: ['an easy recovery run', 150],
  runwalk: ['a run–walk session', 150],
  easy: ['an easy run', 155],
  long: ['a long, steady endurance run', 160],
  fartlek: ['a fartlek run with fast and easy surges', 170],
  tempo: ['a tempo run', 170],
  threshold: ['a threshold run', 170],
  hills: ['a hill repeat run', 170],
  intervals: ['an interval run', 175],
  reps: ['a fast repetition run', 180],
  timetrial: ['a hard time trial', 175],
  assessment: ['a hard time trial', 175],
  race: ['a race', 175],
};
const NOT_RUNS = new Set(['rest', 'strength', 'mobility', 'cross']);

/** Prompt text for workout `w`, or null for non-running sessions. */
export function playlistPrompt(w, { genres = 'high-energy Hip-Hop and Rock' } = {}) {
  if (!w || NOT_RUNS.has(w.type)) return null;
  let [kind, bpm] = KIND[w.type] || ['a steady run', 160];
  if (w.type === 'easy' && /strides/i.test(w.title || '')) [kind, bpm] = ['an easy run that finishes with a few short, fast strides', 160];
  const min = Math.max(10, Math.ceil((w.estDuration || 1800) / 300) * 5); // round up to 5 min so the music outlasts the run
  return `I am going for a run. Build me a playlist of music to accompany & guide me. Make the music choice a mix of my favourite songs and new discoveries, but make it ${genres.trim() || 'high-energy Hip-Hop and Rock'}. I want to run for ${min} minutes. Make it ${kind}. The tempo should be around ${bpm} BPM, matched to my running pace.`;
}
