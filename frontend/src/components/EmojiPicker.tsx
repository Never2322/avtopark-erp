// Эмодзи: панель с группами и кнопка, которая её открывает. Используется в чатах и в объявлениях.
import { useEffect, useRef, useState } from "react";
import { Smile } from "lucide-react";

// эмодзи по группам: самые нужные в рабочей переписке сверху
const EMOJI: { title: string; list: string }[] = [
  { title: "Часто", list: "👍 👌 🙏 ✅ ❌ ⚠️ 🔥 💪 👏 🤝 😀 😂 😉 😊 😍 🤔 😅 😢 😡 🙂" },
  { title: "Смайлы", list: "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 😎 🤓 🧐 🤨 😐 😑 😶 🙄 😏 😬 😌 😔 😪 😴 😷 🤒 🤕 🤢 🥵 🥶 😵 🤯 🥳 😕 😟 😮 😲 😳 🥺 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 👻 💀 🤖" },
  { title: "Жесты", list: "👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 👋 🤝 🙏 👏 🙌 💪 ✍️ 🫡 🤷 🤦 🙋 🙅 🙆" },
  { title: "Работа", list: "🚛 🚚 🚜 🚗 🚙 🚌 🛻 ⛽ 🛞 🔧 🔨 🛠️ ⚙️ 🔩 🧰 🪛 🧯 🚧 🦺 ⛑️ 🗑️ ♻️ 📦 📋 📝 📄 📊 📈 📅 ⏰ ⏱️ 💰 💵 💳 🧾 📞 📱 💻 🖨️ 📷 🔑 🔒" },
  { title: "Знаки", list: "✅ ☑️ ✔️ ❌ ❗ ❓ ⚠️ ⛔ 🚫 ⭐ 🌟 ✨ 🔥 💯 💡 🔔 📌 📍 🎉 🎊 🎁 🏆 🥇 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 ➕ ➖ ➡️ ⬅️ ⬆️ ⬇️ 🔄" },
  { title: "Погода и еда", list: "☀️ 🌤️ ⛅ ☁️ 🌧️ ⛈️ 🌨️ ❄️ ☃️ 🌬️ 🌫️ 🌈 ☔ 🎄 🎅 ☕ 🍵 🥤 🍔 🍕 🌭 🥪 🍞 🍎 🍰 🍫" },
];

/** Панель эмодзи: группы вкладками, закрывается кликом мимо или Esc. */
export function EmojiPanel({ onPick, onClose, below }: { onPick: (e: string) => void; onClose: () => void; below?: boolean }) {
  const [tab, setTab] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest(".chat-emoji-wrap")) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    document.addEventListener("mousedown", out);
    document.addEventListener("keydown", esc, true);
    return () => { document.removeEventListener("mousedown", out); document.removeEventListener("keydown", esc, true); };
  }, [onClose]);
  return (
    <div className={`chat-emoji ${below ? "below" : ""}`} ref={ref} role="dialog" aria-label="Эмодзи">
      <div className="chat-emoji-tabs">
        {EMOJI.map((g, i) => <button key={g.title} type="button" className={i === tab ? "on" : ""} onClick={() => setTab(i)}>{g.title}</button>)}
      </div>
      <div className="chat-emoji-grid">
        {EMOJI[tab].list.split(" ").filter(Boolean).map((e, i) => <button key={i} type="button" onClick={() => onPick(e)} aria-label={e}>{e}</button>)}
      </div>
    </div>
  );
}

/** Вставить эмодзи в поле туда, где стоит курсор (или заменить выделенное). Возвращает новый текст или null, если не влезает. */
export function insertAt(el: HTMLInputElement | HTMLTextAreaElement | null, value: string, emoji: string, max: number): string | null {
  const start = el?.selectionStart ?? value.length, end = el?.selectionEnd ?? value.length;
  const next = value.slice(0, start) + emoji + value.slice(end);
  if (next.length > max) return null;
  requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + emoji.length, start + emoji.length); });
  return next;
}

/** Кнопка со смайликом и панель под ней. */
export function EmojiButton({ onPick, below, title = "Эмодзи" }: { onPick: (e: string) => void; below?: boolean; title?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="chat-emoji-wrap">
      <button type="button" className={`btn ghost icon-btn chat-tool ${open ? "on" : ""}`} onClick={() => setOpen((v) => !v)}
        aria-label={title} aria-expanded={open} title={title}><Smile size={19} /></button>
      {open && <EmojiPanel onPick={onPick} onClose={() => setOpen(false)} below={below} />}
    </div>
  );
}
