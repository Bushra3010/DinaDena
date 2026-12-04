'use client';

// A ringing tone for incoming work, made with Web Audio so there is no sound file to ship.
// Browsers (and the Android WebView) only allow sound after the user has touched the page once,
// so the audio context is created on the first tap and reused after that.

let ctx: AudioContext | null = null;
let unlockInstalled = false;

function audio(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  ctx ??= new Ctor();
  return ctx;
}

// Browsers refuse (and log an error for) vibration before the user has touched the page.
function canVibrate() {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return false;
  const activation = (navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }).userActivation;
  return activation ? activation.hasBeenActive : true;
}

/** Call once on app start: the first tap anywhere unlocks sound for later rings. */
export function installAudioUnlock() {
  if (unlockInstalled || typeof window === 'undefined') return;
  unlockInstalled = true;
  const unlock = () => {
    audio()?.resume().catch(() => undefined);
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock);
  window.addEventListener('keydown', unlock);
}

// One "ring": two short bursts of a two-tone chime, like a phone.
function ringOnce(a: AudioContext) {
  const start = a.currentTime + 0.02;
  for (const offset of [0, 0.45]) {
    for (const [freq, delay] of [[880, 0], [1175, 0.12]] as const) {
      const osc = a.createOscillator();
      const gain = a.createGain();
      osc.type = 'triangle';
      osc.frequency.value = freq;
      const t = start + offset + delay;
      gain.gain.setValueAtTime(0, t);
      gain.gain.linearRampToValueAtTime(0.35, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
      osc.connect(gain).connect(a.destination);
      osc.start(t);
      osc.stop(t + 0.32);
    }
  }
}

/**
 * Rings every 2 seconds (and vibrates where supported) until the returned stop function runs,
 * or for at most `maxMs`.
 */
export function startRinging(maxMs = 60_000): () => void {
  const a = audio();
  a?.resume().catch(() => undefined);
  const tick = () => {
    if (a && a.state === 'running') ringOnce(a);
    if (canVibrate()) navigator.vibrate([400, 200, 400]);
  };
  tick();
  const id = setInterval(tick, 2000);
  const timeout = setTimeout(() => stop(), maxMs);
  function stop() {
    clearInterval(id);
    clearTimeout(timeout);
    if (canVibrate()) navigator.vibrate(0);
  }
  return stop;
}

/** A single short chime, e.g. to confirm a request was sent. */
export function chime() {
  const a = audio();
  if (!a) return;
  a.resume().then(() => ringOnce(a)).catch(() => undefined);
}
