// Renders the web app's huddle chime as the native apps' ring, so a phone
// rings like an open tab: one chime every RING_EVERY_MS. Run it from the
// repository root after changing the chime (needs ffmpeg with libvorbis):
//
//   bun scripts/huddle-ring.ts
//
// Android repeats one cycle (FLAG_INSISTENT) until the ring stops or times
// out. iOS plays a notification sound once and ignores sounds of 30 seconds
// or more, so its file holds as many whole rings as fit.
import { spawnSync } from "node:child_process";
import { RING_EVERY_MS } from "../frontend/huddle-state";
import { chimes } from "../frontend/sounds";

const RATE = 22_050;
const PEAK = 0.7;
const { notes, spacing, noteLength } = chimes.huddles;
const cycle = RING_EVERY_MS / 1000;

// The same envelope as frontend/sounds.ts: a 12 ms attack, then an
// exponential decay that reaches 0.0001 just before each note stops.
function addChime(samples: Float32Array, start: number) {
  for (const [index, frequency] of notes.entries()) {
    const begin = start + index * spacing;
    const attackEnd = begin + 0.012;
    const decayEnd = begin + noteLength - 0.01;
    const first = Math.floor(begin * RATE);
    const last = Math.min(
      samples.length,
      Math.ceil((begin + noteLength) * RATE),
    );
    for (let i = first; i < last; i++) {
      const t = i / RATE;
      const gain =
        t < attackEnd
          ? (t - begin) / 0.012
          : t < decayEnd
            ? 0.0001 ** ((t - attackEnd) / (decayEnd - attackEnd))
            : 0.0001;
      samples[i] += gain * Math.sin(2 * Math.PI * frequency * (t - begin));
    }
  }
}

function render(rings: number) {
  const samples = new Float32Array(Math.round(rings * cycle * RATE));
  for (let ring = 0; ring < rings; ring++) addChime(samples, ring * cycle);
  const loudest = samples.reduce((max, s) => Math.max(max, Math.abs(s)), 0);
  return samples.map((s) => (s / loudest) * PEAK);
}

function encode(samples: Float32Array, output: string, codec: string[]) {
  const result = spawnSync(
    "ffmpeg",
    [
      ...["-hide_banner", "-loglevel", "error", "-y"],
      ...["-f", "f32le", "-ar", String(RATE), "-ac", "1", "-i", "pipe:0"],
      ...["-map_metadata", "-1", "-fflags", "+bitexact"],
      ...codec,
      output,
    ],
    {
      input: Buffer.from(samples.buffer),
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
  if (result.status !== 0) throw new Error(`ffmpeg failed for ${output}`);
  console.log(`Wrote ${output} (${(samples.length / RATE).toFixed(1)} s)`);
}

encode(render(1), "mobile/android/app/src/main/res/raw/huddle_ring.ogg", [
  ...["-c:a", "libvorbis", "-q:a", "4"],
]);
// Rings at 0, 4, … 24 s: 28 s in all, under iOS's 30-second limit.
encode(render(Math.floor(30 / cycle)), "mobile/ios/Omnichat/huddle-ring.caf", [
  ...["-ar", "16000", "-c:a", "adpcm_ima_qt", "-f", "caf"],
]);
