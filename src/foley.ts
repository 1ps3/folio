import { useEffect, useState } from 'react';

const STORAGE_KEY = 'folio-foley';
const CHANGE_EVENT = 'folio-foley-change';

const CLIP_URLS = {
  paperRip: '/sounds/paper-rip.mp3',
  bookOpen: '/sounds/book-open.wav',
  pageFlip1: '/sounds/page-flip-1.wav',
  pageFlip2: '/sounds/page-flip-2.wav',
  pageFlip3: '/sounds/page-flip-3.wav'
} as const;

type ClipKey = keyof typeof CLIP_URLS;
const PAGE_FLIPS: ClipKey[] = ['pageFlip1', 'pageFlip2', 'pageFlip3'];

let enabledCache: boolean | null = null;
let audioCtx: AudioContext | null = null;
let audioUnlocked = false;
let unlockListenersAttached = false;
const bufferCache = new Map<ClipKey, Promise<AudioBuffer | null>>();
let lastFlipIdx = -1;

export function isFoleyEnabled(): boolean {
  if (enabledCache !== null) return enabledCache;
  try {
    enabledCache = window.localStorage.getItem(STORAGE_KEY) !== 'off';
  } catch {
    enabledCache = true;
  }
  return enabledCache;
}

export function setFoleyEnabled(next: boolean): void {
  enabledCache = next;
  if (next && !audioUnlocked) attachUnlockListeners();
  try {
    window.localStorage.setItem(STORAGE_KEY, next ? 'on' : 'off');
  } catch {
    // Storage unavailable; keep for this session.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useFoley(): { enabled: boolean; toggle: () => void } {
  const [enabled, setEnabled] = useState(isFoleyEnabled);
  useEffect(() => {
    const sync = () => setEnabled(isFoleyEnabled());
    window.addEventListener(CHANGE_EVENT, sync);
    return () => window.removeEventListener(CHANGE_EVENT, sync);
  }, []);
  return {
    enabled,
    toggle: () => {
      const next = !isFoleyEnabled();
      setFoleyEnabled(next);
      if (next) playShelfSlide();
    }
  };
}

function detachUnlockListeners(): void {
  if (!unlockListenersAttached || typeof window === 'undefined') return;
  unlockListenersAttached = false;
  window.removeEventListener('pointerdown', handleFirstGesture);
  window.removeEventListener('keydown', handleFirstGesture);
}

/** Pre-unlocks Web Audio on the first user gesture so iOS Safari plays clips on the first tap. */
function handleFirstGesture(): void {
  if (audioUnlocked) {
    detachUnlockListeners();
    return;
  }
  if (!isFoleyEnabled()) return;
  const ac = getContext();
  if (!ac) {
    detachUnlockListeners();
    return;
  }
  try {
    const silent = ac.createBuffer(1, 1, ac.sampleRate);
    const src = ac.createBufferSource();
    src.buffer = silent;
    src.connect(ac.destination);
    src.start(0);
  } catch {
    // Ignore if browser policy still blocks playback on this event.
  }
  const markIfRunning = () => {
    if (ac.state === 'running') {
      audioUnlocked = true;
      detachUnlockListeners();
    }
  };
  if (ac.state === 'suspended') {
    ac.resume().then(markIfRunning, () => {});
  } else {
    markIfRunning();
  }
}

function attachUnlockListeners(): void {
  if (unlockListenersAttached || audioUnlocked || typeof window === 'undefined') return;
  unlockListenersAttached = true;
  window.addEventListener('pointerdown', handleFirstGesture, { passive: true });
  window.addEventListener('keydown', handleFirstGesture, { passive: true });
}

attachUnlockListeners();

function getContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) audioCtx = new Ctx();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  if (audioCtx.state === 'running') {
    audioUnlocked = true;
    detachUnlockListeners();
  }
  return audioCtx;
}

function loadBuffer(key: ClipKey): Promise<AudioBuffer | null> {
  const existing = bufferCache.get(key);
  if (existing) return existing;
  const ac = getContext();
  if (!ac) return Promise.resolve(null);
  const job = fetch(CLIP_URLS[key])
    .then((res) => (res.ok ? res.arrayBuffer() : Promise.reject(new Error('not ok'))))
    .then((buf) => ac.decodeAudioData(buf))
    .catch(() => {
      bufferCache.delete(key);
      return null;
    });
  bufferCache.set(key, job);
  return job;
}

function playClip(key: ClipKey, volume: number, rate = 1): void {
  if (!isFoleyEnabled()) return;
  const ac = getContext();
  if (!ac) return;
  loadBuffer(key).then((buffer) => {
    if (!buffer || !isFoleyEnabled()) return;
    try {
      const src = ac.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = rate;
      const gain = ac.createGain();
      gain.gain.value = volume;
      src.connect(gain).connect(ac.destination);
      src.start();
    } catch {
      // Ignore playback errors when audio is blocked by browser policy.
    }
  });
}

function noiseBuffer(ac: AudioContext, seconds: number): AudioBuffer {
  const len = Math.floor(ac.sampleRate * seconds);
  const buf = ac.createBuffer(1, len, ac.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
  return buf;
}

/** Crisp CC0 paper rip when tearing the checkout receipt. */
export function playReceiptTear(): void {
  playClip('paperRip', 0.44);
}

/** Weighted synthesized hardcover thud as each bought book lands in the desk pile. */
export function playBookDrop(index = 0): void {
  if (!isFoleyEnabled()) return;
  const ac = getContext();
  if (!ac) return;
  try {
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'triangle';
    const startHz = Math.max(76, 116 - (index % 5) * 7 + (Math.random() - 0.5) * 6);
    osc.frequency.setValueAtTime(startHz, now);
    osc.frequency.exponentialRampToValueAtTime(40, now + 0.095);
    gain.gain.setValueAtTime(0.22, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.105);
    osc.connect(gain).connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.115);
  } catch {
    // Ignore when blocked.
  }
}

/** Random CC0 page flip cycling across three recordings so consecutive turns stay organic. */
export function playPageTurn(): void {
  let idx = Math.floor(Math.random() * PAGE_FLIPS.length);
  if (idx === lastFlipIdx) idx = (idx + 1 + Math.floor(Math.random() * (PAGE_FLIPS.length - 1))) % PAGE_FLIPS.length;
  lastFlipIdx = idx;
  const rate = 0.96 + Math.random() * 0.08;
  playClip(PAGE_FLIPS[idx], 0.36, rate);
}

/** Soft synthesized walnut-and-cloth slide when pulling or turning a spine on the shelf. */
export function playShelfSlide(): void {
  if (!isFoleyEnabled()) return;
  const ac = getContext();
  if (!ac) return;
  try {
    const now = ac.currentTime;
    const src = ac.createBufferSource();
    src.buffer = noiseBuffer(ac, 0.16);
    const bp = ac.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.setValueAtTime(600, now);
    bp.frequency.linearRampToValueAtTime(980, now + 0.14);
    bp.Q.value = 2.2;
    const gain = ac.createGain();
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.11, now + 0.04);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
    src.connect(bp).connect(gain).connect(ac.destination);
    src.start(now);
  } catch {
    // Ignore when blocked.
  }
}

/** Crisp CC0 hardcover open when launching the Reader or Look Inside. */
export function playBookOpen(): void {
  playClip('bookOpen', 0.42);
}

/** Tiny tactile wooden tick as Shelf Roulette scans across spines. */
export function playShelfTick(step = 0): void {
  if (!isFoleyEnabled()) return;
  const ac = getContext();
  if (!ac) return;
  try {
    const now = ac.currentTime;
    const osc = ac.createOscillator();
    const gain = ac.createGain();
    osc.type = 'sine';
    const hz = 520 + (step % 6) * 28;
    osc.frequency.setValueAtTime(hz, now);
    osc.frequency.exponentialRampToValueAtTime(hz * 0.55, now + 0.028);
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.032);
    osc.connect(gain).connect(ac.destination);
    osc.start(now);
    osc.stop(now + 0.035);
  } catch {
    // Ignore when blocked.
  }
}
