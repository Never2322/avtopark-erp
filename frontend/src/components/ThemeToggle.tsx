import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, Cloud, Droplet, Flame, Gem, Leaf, Moon, Sparkles, Sun, Sunset, Wheat } from "lucide-react";
import { THEMES, useTheme, type Theme } from "../theme";

const ICON = { dark: Moon, light: Sun, sky: Cloud, mint: Leaf, sand: Wheat, azure: Droplet, crimson: Flame, emerald: Gem, violet: Sparkles, amber: Sunset } as const;

/** Выбор темы оформления: чёрная, светлая, багровая, изумрудная, неоновая или янтарная. */
export function ThemeToggle() {
  const [theme, setTheme] = useTheme();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setOpen(false); ref.current?.querySelector("button")?.focus(); } };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);
  // Меню прижато к правому краю кнопки. На телефоне кнопка стоит левее середины шапки, и меню уезжало за левый край экрана:
  // после открытия сдвигаем его так, чтобы оно целиком помещалось на экране (с отступом 8px).
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const m = menuRef.current;
    if (!open || !m) return;
    const fit = () => {
      m.style.right = "";
      m.style.maxHeight = "";
      // считаем по кнопке и offset-размерам: у меню есть анимация появления (scale), getBoundingClientRect самого меню врёт
      const btn = ref.current!.getBoundingClientRect(), vw = document.documentElement.clientWidth, gap = 8;
      const left = btn.right - m.offsetWidth, right = btn.right;
      const shift = left < gap ? gap - left : right > vw - gap ? vw - gap - right : 0;
      if (shift) m.style.right = `${-shift}px`;
      const room = window.innerHeight - btn.bottom - 6 - gap;   // длинный список на низком экране — прокручивается
      if (m.offsetHeight > room) m.style.maxHeight = `${Math.max(160, room)}px`;
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);
  const Icon = ICON[theme];
  const pick = (t: Theme) => { setTheme(t); setOpen(false); };
  return (
    <div className="theme-pick" ref={ref}>
      <button type="button" className="btn ghost icon-btn theme-toggle" onClick={() => setOpen((v) => !v)} aria-haspopup="menu" aria-expanded={open}
        aria-label={`Тема оформления: ${THEMES.find((x) => x.id === theme)!.label}. Выбрать другую`} title="Тема оформления">
        <Icon size={18} aria-hidden />
      </button>
      {open && (
        <div className="menu theme-menu" role="menu" aria-label="Тема оформления" ref={menuRef}>
          {THEMES.map((t) => {
            const I = ICON[t.id];
            return (
              <button key={t.id} type="button" role="menuitemradio" aria-checked={theme === t.id} onClick={() => pick(t.id)}>
                <span className={`theme-dot theme-dot-${t.id}`} aria-hidden><I size={13} /></span> {t.label}
                {theme === t.id && <Check size={15} aria-hidden className="theme-check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
