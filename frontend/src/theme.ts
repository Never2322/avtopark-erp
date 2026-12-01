// Темы: чёрная (по умолчанию), голубая, светлая, нежно-голубая, мятная, песочная, багровая, изумрудная, неоновая и янтарная.
// Нежно-голубая, мятная и песочная — варианты светлой: на странице data-theme="light" и data-tint, так действуют все правила светлой темы. Выбор хранится в браузере.
// Первый кадр рисует маленький скрипт в index.html, чтобы страница не мигала тёмным перед другой темой.
import { useSyncExternalStore } from "react";
import { appStatusBar } from "./native";

export type Theme = "dark" | "azure" | "light" | "sky" | "mint" | "sand" | "crimson" | "emerald" | "violet" | "amber";
/** Светлые варианты: оттенок поверх светлой темы. */
const TINTS = new Set<Theme>(["sky", "mint", "sand"]);
export const THEMES: { id: Theme; label: string }[] = [{ id: "dark", label: "Чёрная" }, { id: "azure", label: "Голубая" }, { id: "light", label: "Светлая" }, { id: "sky", label: "Нежно-голубая" }, { id: "mint", label: "Мятная" }, { id: "sand", label: "Песочная" }, { id: "crimson", label: "Багровая" },
  { id: "emerald", label: "Изумрудная" }, { id: "violet", label: "Неоновая" }, { id: "amber", label: "Янтарная" }];
const KEY = "erp-theme";
const COLOR: Record<Theme, string> = { dark: "#040915", light: "#EDF2FA", sky: "#E9F4FD", mint: "#EEF6F3", sand: "#F6F2EA", azure: "#03101B", crimson: "#0D0207", emerald: "#020C0A", violet: "#07030F", amber: "#0C0803" };
const listeners = new Set<() => void>();

function stored(): Theme {
  try { const v = localStorage.getItem(KEY); return v && Object.prototype.hasOwnProperty.call(COLOR, v) ? (v as Theme) : "dark"; } catch { return "dark"; }
}

let current: Theme = stored();

function apply(t: Theme) {
  document.documentElement.dataset.theme = TINTS.has(t) ? "light" : t;
  if (TINTS.has(t)) document.documentElement.dataset.tint = t; else delete document.documentElement.dataset.tint;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", COLOR[t]);
  appStatusBar(t === "light" || TINTS.has(t));            // в приложении Android: тёмные значки часов на светлой теме
}

export function initTheme() {
  apply(current);
  // выбор, сделанный в другой вкладке, подхватывается сразу
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY) return;
    current = stored();
    apply(current);
    listeners.forEach((f) => f());
  });
}

export function setTheme(t: Theme) {
  current = t;
  try { localStorage.setItem(KEY, t); } catch { /* хранилище закрыто: тема продержится до закрытия вкладки */ }
  const run = () => { apply(t); listeners.forEach((f) => f()); };
  // плавная смена темы: старая картинка растворяется в новой (там, где браузер это умеет и движение не выключено)
  const doc = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (doc.startViewTransition && !document.hidden && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) doc.startViewTransition(run);
  else run();
}

export function useTheme(): [Theme, (t: Theme) => void] {
  const t = useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => current, () => "dark" as Theme);
  return [t, setTheme];
}
