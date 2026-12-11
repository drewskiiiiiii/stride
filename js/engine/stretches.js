// Pre-run mobility for tight hips, hamstrings and lower back (~6 min).
// Dynamic (moving) stretches: before running they loosen without the short-term loss of power that
// long static holds can cause; static stretching is better after the run.
export const PRE_RUN = [
  { label: 'Cat–cow', value: 45, detail: '45 seconds', cue: 'On hands and knees, slowly arch and round your back. Eases a tight lower back.' },
  { label: 'Hip circles', value: 45, detail: '45 seconds, switch direction halfway', cue: 'Hands on hips, big slow circles to open the hips.' },
  { label: 'Leg swings, front to back', value: 60, detail: '30 seconds each leg', cue: 'Hold something for balance, swing from the hip, gradually bigger. Loosens hamstrings and hip flexors.' },
  { label: 'Leg swings, side to side', value: 60, detail: '30 seconds each leg', cue: 'Swing across your body and out to the side. Opens the inner and outer hip.' },
  { label: 'World’s greatest stretch', value: 60, detail: 'alternate sides, about 4 each', cue: 'Long lunge, hand down inside the front foot, rotate your chest and arm to the sky. Hips, hamstrings and back in one.' },
  { label: 'Hamstring sweeps', value: 45, detail: '45 seconds, alternating', cue: 'Heel forward, toes up, hinge and sweep both hands down toward the ground. Keep it gentle.' },
  { label: 'Glute bridges', value: 30, detail: '30 seconds', cue: 'On your back, drive through your heels and squeeze your glutes. Takes load off the lower back.' },
];
export const PRE_RUN_SEC = PRE_RUN.reduce((a, x) => a + x.value, 0);

const NOT_RUNS = new Set(['rest', 'strength', 'mobility', 'cross']);

/** The workout with the stretch routine in front of it (runs only). */
export function withStretches(w) {
  if (!w?.steps?.length || NOT_RUNS.has(w.type) || w.steps[0]?.stretch) return w;
  const steps = PRE_RUN.map((x) => ({ kind: 'exercise', stretch: true, label: x.label, measure: 'time', value: x.value, detail: x.detail, cue: `${x.cue} Stop if anything causes sharp pain.` }));
  return { ...w, steps: [...steps, ...w.steps], estDuration: (w.estDuration || 0) + PRE_RUN_SEC };
}
