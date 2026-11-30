// Звуковые оповещения: новое сообщение в чате и новое уведомление в колокольчике. Звук не из файла, а синтезируется браузером
// (Web Audio): короткие мягкие колокольчики. Включён ли звук и громкость — у каждого свои, хранятся в браузере.
// Браузеры не дают играть звук, пока человек ни разу не нажал на страницу: первый клик «будит» звук.
import { useEffect, useRef, useSyncExternalStore } from "react";

export type SoundKind = "message" | "notice";
type Settings = { on: boolean; volume: number };
const KEY = "erp-sound";
const LAST = "erp-sound-last";
const DEFAULTS: Settings = { on: true, volume: 0.6 };
const listeners = new Set<() => void>();

function read(): Settings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || "null");
    return v && typeof v.on === "boolean" ? { on: v.on, volume: Math.min(1, Math.max(0, Number(v.volume) || 0)) } : DEFAULTS;
  } catch { return DEFAULTS; }
}
let current = read();

export function setSound(patch: Partial<Settings>) {
  current = { ...current, ...patch };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* хранилище закрыто: до закрытия вкладки */ }
  listeners.forEach((f) => f());
}

export function useSound(): Settings {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => current, () => DEFAULTS);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => { if (e.key === KEY) { current = read(); listeners.forEach((f) => f()); } });
}

let ctx: AudioContext | null = null;
function audio(): AudioContext | null {
  try {
    if (!ctx) ctx = new (window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext)();
    if (ctx.state === "suspended") void ctx.resume();
    return ctx;
  } catch { return null; }
}

/** Первый клик или нажатие клавиши разрешает браузеру играть звук. */
export function unlockSoundOnFirstGesture() {
  const go = () => { const a = audio(); if (a && a.state === "running") { window.removeEventListener("pointerdown", go); window.removeEventListener("keydown", go); } };
  window.addEventListener("pointerdown", go);
  window.addEventListener("keydown", go);
}

/** Нота колокольчика: синус с обертонами, быстрая атака и мягкое затухание. */
function bell(ac: AudioContext, freq: number, at: number, length: number, gain: number) {
  const out = ac.createGain();
  out.gain.setValueAtTime(0.0001, at);
  out.gain.exponentialRampToValueAtTime(gain, at + 0.012);
  out.gain.exponentialRampToValueAtTime(0.0001, at + length);
  out.connect(ac.destination);
  const parts: [number, number][] = [[1, 1], [2, 0.28], [3.01, 0.08]];
  for (const [mult, level] of parts) {
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = "sine";
    o.frequency.setValueAtTime(freq * mult, at);
    g.gain.value = level;
    o.connect(g).connect(out);
    o.start(at);
    o.stop(at + length + 0.05);
  }
}

/** Проиграть звук. force — даже если звук выключен (кнопка «Проверить»). */
export function playSound(kind: SoundKind, force = false) {
  const s = current;
  if (!force && (!s.on || s.volume <= 0)) return;
  if (!force) {
    // если открыто несколько вкладок, звенит одна
    try {
      const last = JSON.parse(localStorage.getItem(LAST) || "null");
      if (last && last.kind === kind && Date.now() - last.at < 2500) return;
      localStorage.setItem(LAST, JSON.stringify({ kind, at: Date.now() }));
    } catch { /* без хранилища просто играем */ }
  }
  const ac = audio();
  if (!ac || ac.state !== "running") return;
  const t = ac.currentTime + 0.02;
  const v = 0.22 * (force ? Math.max(s.volume, 0.3) : s.volume);
  if (kind === "message") {
    bell(ac, 880, t, 0.35, v);
    bell(ac, 1318.5, t + 0.09, 0.5, v * 0.9);
  } else {
    bell(ac, 659.3, t, 0.45, v);
    bell(ac, 830.6, t + 0.14, 0.45, v * 0.9);
    bell(ac, 987.8, t + 0.28, 0.7, v * 0.85);
  }
}

/** Звенит, когда число (непрочитанные) выросло. Первое значение после загрузки страницы не звенит. */
export function useChimeOnRise(value: number | undefined, kind: SoundKind) {
  const prev = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (value === undefined) return;
    if (prev.current !== undefined && value > prev.current) playSound(kind);
    prev.current = value;
  }, [value, kind]);
}
