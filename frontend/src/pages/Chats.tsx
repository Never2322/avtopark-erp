// «Чаты»: любой пользователь пишет любому. Слева список чатов, справа переписка. Новые сообщения подтягиваются сами
// раз в несколько секунд. На телефоне — либо список, либо открытый чат с кнопкой «назад».
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, CheckCheck, Download, FileText, LogOut, MessageSquarePlus, MessagesSquare, Paperclip, Search, SendHorizontal, Smile, Trash2, UserPlus, Users, X } from "lucide-react";
import { api, errorText, get, post, upload } from "../api";
import { fmtSize } from "../format";
import { Alert, Button, Empty, Field, Modal, Spinner, useToast } from "../ui";

type ChatFile = { id: number; name: string; size: number; type: string; image: boolean; width: number | null; height: number | null };
type Msg = { id: number; author_id: number | null; author: string; mine: boolean; text: string; deleted: boolean; created_at: string; files: ChatFile[] };

const MAX_FILES = 10;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 50 * 1024 * 1024;
const fileUrl = (chat: number, f: ChatFile, mode: "" | "thumb" | "download" = "") => `/api/chats/${chat}/files/${f.id}${mode ? `?${mode}=1` : ""}`;
/** Подпись вложений для списка чатов, если текста нет. */
const filesLabel = (files: ChatFile[]) => (files.every((f) => f.image) ? (files.length > 1 ? `📷 Фото: ${files.length}` : "📷 Фото") : `📎 ${files.length > 1 ? `Файлов: ${files.length}` : files[0].name}`);

// эмодзи по группам: самые нужные в рабочей переписке сверху
const EMOJI: { title: string; list: string }[] = [
  { title: "Часто", list: "👍 👌 🙏 ✅ ❌ ⚠️ 🔥 💪 👏 🤝 😀 😂 😉 😊 😍 🤔 😅 😢 😡 🙂" },
  { title: "Смайлы", list: "😀 😃 😄 😁 😆 😅 🤣 😂 🙂 🙃 😉 😊 😇 🥰 😍 🤩 😘 😋 😜 🤪 😎 🤓 🧐 🤨 😐 😑 😶 🙄 😏 😬 😌 😔 😪 😴 😷 🤒 🤕 🤢 🥵 🥶 😵 🤯 🥳 😕 😟 😮 😲 😳 🥺 😨 😰 😥 😢 😭 😱 😖 😣 😞 😓 😩 😫 🥱 😤 😡 😠 🤬 👻 💀 🤖" },
  { title: "Жесты", list: "👍 👎 👌 ✌️ 🤞 🤟 🤘 🤙 👈 👉 👆 👇 ☝️ ✋ 🤚 🖐️ 👋 🤝 🙏 👏 🙌 💪 ✍️ 🫡 🤷 🤦 🙋 🙅 🙆" },
  { title: "Работа", list: "🚛 🚚 🚜 🚗 🚙 🚌 🛻 ⛽ 🛞 🔧 🔨 🛠️ ⚙️ 🔩 🧰 🪛 🧯 🚧 🦺 ⛑️ 🗑️ ♻️ 📦 📋 📝 📄 📊 📈 📅 ⏰ ⏱️ 💰 💵 💳 🧾 📞 📱 💻 🖨️ 📷 🔑 🔒" },
  { title: "Знаки", list: "✅ ☑️ ✔️ ❌ ❗ ❓ ⚠️ ⛔ 🚫 ⭐ 🌟 ✨ 🔥 💯 💡 🔔 📌 📍 🎉 🎊 🎁 🏆 🥇 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 ➕ ➖ ➡️ ⬅️ ⬆️ ⬇️ 🔄" },
  { title: "Погода и еда", list: "☀️ 🌤️ ⛅ ☁️ 🌧️ ⛈️ 🌨️ ❄️ ☃️ 🌬️ 🌫️ 🌈 ☔ 🎄 🎅 ☕ 🍵 🥤 🍔 🍕 🌭 🥪 🍞 🍎 🍰 🍫" },
];
type ChatRow = { id: number; is_group: boolean; title: string; members: number; unread: number; last: Msg | null; updated_at: string };
type Head = { id: number; is_group: boolean; title: string; members: { user_id: number; name: string; me: boolean }[] };
type Person = { user_id: number; name: string; position: string };

const POLL_MS = 4000;
const time = (iso: string) => new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
const dayKey = (iso: string) => new Date(iso).toDateString();
function dayLabel(iso: string) {
  const d = new Date(iso), now = new Date(), y = new Date(now.getTime() - 86_400_000);
  if (d.toDateString() === now.toDateString()) return "Сегодня";
  if (d.toDateString() === y.toDateString()) return "Вчера";
  return d.toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
}
function shortWhen(iso: string) {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? time(iso) : d.toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}
const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

export function Chats() {
  const { id } = useParams();
  const chatId = id ? Number(id) : null;
  const [dialog, setDialog] = useState<"direct" | "group" | null>(null);
  const [q, setQ] = useState("");
  const list = useQuery({ queryKey: ["chats"], queryFn: () => get<{ items: ChatRow[] }>("/chats"), refetchInterval: 10_000 });
  const rows = (list.data?.items ?? []).filter((c) => !q.trim() || c.title.toLowerCase().includes(q.trim().toLowerCase()));

  return (
    <div className={`chat-page ${chatId ? "has-open" : ""}`}>
      <aside className="chat-list card">
        <div className="chat-list-head">
          <h1><MessagesSquare size={20} aria-hidden /> Чаты</h1>
          <div className="row" style={{ gap: 6 }}>
            <Button variant="primary" size="sm" icon={MessageSquarePlus} onClick={() => setDialog("direct")}>Написать</Button>
            <Button size="sm" icon={Users} onClick={() => setDialog("group")} title="Общий чат на несколько человек">Общий</Button>
          </div>
        </div>
        <label className="chat-search"><Search size={15} aria-hidden /><input className="input" placeholder="Найти чат" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <div className="chat-rows">
          {list.isLoading ? <Spinner /> : list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : rows.length === 0 ? (
            <Empty icon={MessagesSquare} title={q ? "Ничего не нашлось" : "Чатов пока нет"}>{!q && "Нажмите «Написать» и выберите человека — ему придёт сообщение."}</Empty>
          ) : rows.map((c) => (
            <Link key={c.id} to={`/chats/${c.id}`} className={`chat-row ${c.id === chatId ? "on" : ""} ${c.unread ? "unread" : ""}`}>
              <span className={`chat-ava ${c.is_group ? "group" : ""}`} aria-hidden>{c.is_group ? <Users size={17} /> : initials(c.title)}</span>
              <span className="chat-row-main">
                <span className="chat-row-top"><strong>{c.title}</strong><span className="chat-when">{shortWhen(c.last?.created_at ?? c.updated_at)}</span></span>
                <span className="chat-row-bottom">
                  <span className="chat-preview">
                    {c.last ? <>{c.last.mine ? "Вы: " : c.is_group && c.last.author ? `${c.last.author.split(" ")[0]}: ` : ""}{c.last.deleted ? <i>сообщение удалено</i> : c.last.text || (c.last.files?.length ? filesLabel(c.last.files) : "")}</> : <i>сообщений пока нет</i>}
                  </span>
                  {c.unread > 0 && <span className="count" title="Непрочитанные">{c.unread}</span>}
                </span>
              </span>
            </Link>
          ))}
        </div>
      </aside>
      <section className="chat-main card">
        {chatId ? <ChatView key={chatId} id={chatId} /> : (
          <div className="chat-placeholder"><Empty icon={MessagesSquare} title="Выберите чат">Слева — ваши переписки. Чтобы написать новому человеку, нажмите «Написать».</Empty></div>
        )}
      </section>
      {dialog && <NewChat mode={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}

function ChatView({ id }: { id: number }) {
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const head = useQuery({ queryKey: ["chat", id], queryFn: () => get<Head>(`/chats/${id}`), retry: false });
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [more, setMore] = useState(false);
  const [readUpto, setReadUpto] = useState(0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [adding, setAdding] = useState(false);
  const [picked, setPicked] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<ChatFile | null>(null);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  useEffect(() => {                                    // просмотр фото закрывается клавишей Esc
    if (!viewing) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") setViewing(null); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [viewing]);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const lastRef = useRef(0);
  const ready = useRef(false);
  const scrollMode = useRef<{ kind: "bottom" } | { kind: "keep"; height: number } | null>(null);
  const lastId = msgs.length ? msgs[msgs.length - 1].id : 0;
  lastRef.current = lastId;

  const nearBottom = () => { const b = box.current; return !b || b.scrollHeight - b.scrollTop - b.clientHeight < 120; };
  const append = (items: Msg[]) => setMsgs((m) => { const seen = new Set(m.map((x) => x.id)); return [...m, ...items.filter((x) => !seen.has(x.id))]; });

  // первая порция и потом новые раз в несколько секунд (пока вкладка открыта)
  useEffect(() => {
    let alive = true;
    get<{ items: Msg[]; has_more: boolean; read_upto: number }>(`/chats/${id}/messages`).then((r) => {
      if (!alive) return;
      scrollMode.current = { kind: "bottom" };
      setMsgs(r.items); setMore(r.has_more); setReadUpto(r.read_upto); setLoading(false); ready.current = true;
    }).catch((e) => { if (alive) { setErr(errorText(e)); setLoading(false); } });
    const t = window.setInterval(async () => {
      if (!ready.current || document.hidden) return;
      try {
        const r = await get<{ items: Msg[]; read_upto: number }>(`/chats/${id}/messages`, { after_id: lastRef.current });
        if (!alive) return;
        if (r.items.length) { if (nearBottom()) scrollMode.current = { kind: "bottom" }; append(r.items); }
        setReadUpto(r.read_upto);
      } catch { /* сеть пропала — попробуем в следующий раз */ }
    }, POLL_MS);
    return () => { alive = false; ready.current = false; window.clearInterval(t); };
  }, [id]);

  useLayoutEffect(() => {
    const b = box.current, mode = scrollMode.current;
    if (!b || !mode) return;
    if (mode.kind === "bottom") b.scrollTop = b.scrollHeight;
    else b.scrollTop += b.scrollHeight - mode.height;
    scrollMode.current = null;
  }, [msgs]);

  // отметить прочитанным, когда новое сообщение видно на экране
  const readSent = useRef(0);
  useEffect(() => {
    if (!lastId || lastId <= readSent.current) return;
    const mark = () => {
      if (document.hidden || lastRef.current <= readSent.current) return;
      readSent.current = lastRef.current;
      post(`/chats/${id}/read`, { last_id: lastRef.current }).then(() => {
        qc.invalidateQueries({ queryKey: ["chats-unread"] });
        qc.invalidateQueries({ queryKey: ["chats"] });
      }).catch(() => { readSent.current = 0; });
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [id, lastId, qc]);

  const older = async () => {
    if (!msgs.length) return;
    try {
      const r = await get<{ items: Msg[]; has_more: boolean }>(`/chats/${id}/messages`, { before_id: msgs[0].id });
      scrollMode.current = { kind: "keep", height: box.current?.scrollHeight ?? 0 };
      setMsgs((m) => [...r.items, ...m]); setMore(r.has_more);
    } catch (e) { toast.error(errorText(e)); }
  };

  // выбранные файлы: проверяем размер и количество сразу, чтобы не ждать ответа сервера
  const addFiles = (list: FileList | File[] | null) => {
    if (!list) return;
    const incoming = Array.from(list).filter((f) => f.size > 0);
    const big = incoming.find((f) => f.size > MAX_FILE);
    if (big) { toast.error(`Файл «${big.name}» больше 10 МБ`); return; }
    setPicked((cur) => {
      const next = [...cur, ...incoming].slice(0, MAX_FILES);
      if (cur.length + incoming.length > MAX_FILES) toast.error(`За один раз можно отправить не больше ${MAX_FILES} файлов`);
      return next;
    });
  };

  const send = async () => {
    const t = text.trim();
    if ((!t && picked.length === 0) || sending) return;
    if (picked.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) { toast.error("Все файлы вместе больше 50 МБ: отправьте их в несколько сообщений"); return; }
    setSending(true);
    try {
      let m: Msg;
      if (picked.length) {
        const form = new FormData();
        form.append("text", t);
        picked.forEach((f) => form.append("files", f, f.name));
        m = await upload<Msg>(`/chats/${id}/messages/files`, form);
      } else {
        m = await post<Msg>(`/chats/${id}/messages`, { text: t });
      }
      scrollMode.current = { kind: "bottom" };
      append([m]); setText(""); setPicked([]); readSent.current = m.id;
      qc.invalidateQueries({ queryKey: ["chats"] });
    } catch (e) { toast.error(errorText(e)); } finally { setSending(false); }
  };

  // эмодзи вставляется туда, где стоит курсор
  const putEmoji = (e: string) => {
    const el = textRef.current;
    const start = el?.selectionStart ?? text.length, end = el?.selectionEnd ?? text.length;
    const next = text.slice(0, start) + e + text.slice(end);
    if (next.length > 2000) return;
    setText(next);
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(start + e.length, start + e.length); });
  };

  const remove = async (m: Msg) => {
    if (!window.confirm("Удалить это сообщение? Собеседник увидит отметку «Сообщение удалено».")) return;
    try {
      await api("DELETE", `/chats/${id}/messages/${m.id}`);
      setMsgs((all) => all.map((x) => (x.id === m.id ? { ...x, deleted: true, text: "", files: [] } : x)));
      qc.invalidateQueries({ queryKey: ["chats"] });
    } catch (e) { toast.error(errorText(e)); }
  };

  const leave = async () => {
    if (!window.confirm("Выйти из общего чата? Вернуть вас сможет любой его участник.")) return;
    try { await post(`/chats/${id}/leave`); qc.invalidateQueries({ queryKey: ["chats"] }); nav("/chats"); } catch (e) { toast.error(errorText(e)); }
  };

  if (head.error) return <div className="chat-placeholder"><Empty icon={MessagesSquare} title="Чат не найден">Возможно, вы вышли из него. <Link to="/chats">К списку чатов</Link></Empty></div>;
  const h = head.data;
  return (
    <>
      <header className="chat-head">
        <Link to="/chats" className="btn ghost icon-btn chat-back" aria-label="К списку чатов"><ArrowLeft size={18} /></Link>
        <span className={`chat-ava ${h?.is_group ? "group" : ""}`} aria-hidden>{h?.is_group ? <Users size={17} /> : initials(h?.title ?? "")}</span>
        <div className="chat-head-title">
          <strong>{h?.title ?? "…"}</strong>
          {h?.is_group && <span className="muted small" title={h.members.map((m) => m.name).join(", ")}>{h.members.length} участн. · {h.members.map((m) => (m.me ? "вы" : m.name.split(" ")[0])).join(", ")}</span>}
        </div>
        {h?.is_group && <>
          <Button size="sm" icon={UserPlus} onClick={() => setAdding(true)}>Добавить</Button>
          <Button size="sm" variant="ghost" icon={LogOut} onClick={leave} title="Выйти из чата">Выйти</Button>
        </>}
      </header>
      <div className={`chat-msgs ${dragging ? "drop" : ""}`} ref={box}
        onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true); } }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }}
        onDrop={(e) => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}>
        {dragging && <div className="chat-drop-hint"><Paperclip size={22} aria-hidden /> Отпустите, чтобы приложить файлы</div>}
        {loading ? <Spinner /> : err ? <Alert tone="error">{err}</Alert> : <>
          {more && <div className="chat-more"><Button size="sm" variant="ghost" onClick={older}>Показать раньше</Button></div>}
          {msgs.length === 0 && <div className="chat-empty muted">Сообщений пока нет. Напишите первым.</div>}
          {msgs.map((m, i) => {
            const prev = msgs[i - 1];
            const newDay = !prev || dayKey(prev.created_at) !== dayKey(m.created_at);
            const sameAuthor = !newDay && prev && prev.author_id === m.author_id;
            return (
              <div key={m.id}>
                {newDay && <div className="chat-day"><span>{dayLabel(m.created_at)}</span></div>}
                <div className={`chat-msg ${m.mine ? "mine" : ""} ${sameAuthor ? "cont" : ""}`}>
                  <div className="chat-bubble">
                    {h?.is_group && !m.mine && !sameAuthor && <span className="chat-author">{m.author}</span>}
                    {!m.deleted && m.files?.some((f) => f.image) && (
                      <div className={`chat-photos n${Math.min(m.files.filter((f) => f.image).length, 3)}`}>
                        {m.files.filter((f) => f.image).map((f) => (
                          <button type="button" key={f.id} className="chat-photo" onClick={() => setViewing(f)} aria-label={`Открыть фото ${f.name}`}>
                            <img src={fileUrl(id, f, "thumb")} alt={f.name} loading="lazy" />
                          </button>
                        ))}
                      </div>
                    )}
                    {!m.deleted && m.files?.filter((f) => !f.image).map((f) => (
                      <a key={f.id} className="chat-doc" href={fileUrl(id, f, "download")} download={f.name} title="Скачать">
                        <span className="chat-doc-ico" aria-hidden><FileText size={18} /></span>
                        <span className="chat-doc-main"><span className="chat-doc-name">{f.name}</span><span className="chat-doc-size">{fmtSize(f.size)}</span></span>
                        <Download size={16} aria-hidden />
                      </a>
                    ))}
                    {m.deleted ? <i className="muted">Сообщение удалено</i> : m.text && <span className="chat-text">{m.text}</span>}
                    <span className="chat-meta">
                      {time(m.created_at)}
                      {m.mine && !m.deleted && (m.id <= readUpto ? <CheckCheck size={14} aria-label="Прочитано" className="read" /> : <Check size={14} aria-label="Отправлено" />)}
                    </span>
                  </div>
                  {m.mine && !m.deleted && <button type="button" className="chat-del" onClick={() => remove(m)} aria-label="Удалить сообщение" title="Удалить"><Trash2 size={14} /></button>}
                </div>
              </div>
            );
          })}
        </>}
      </div>
      {picked.length > 0 && (
        <div className="chat-picked" aria-label="Файлы к отправке">
          {picked.map((f, i) => (
            <span key={i} className="chat-chip">
              {f.type.startsWith("image/") ? <LocalThumb file={f} /> : <FileText size={15} aria-hidden />}
              <span className="chat-chip-name">{f.name}</span><span className="muted small">{fmtSize(f.size)}</span>
              <button type="button" onClick={() => setPicked((p) => p.filter((_, j) => j !== i))} aria-label={`Убрать ${f.name}`}><X size={14} /></button>
            </span>
          ))}
        </div>
      )}
      <form className="chat-compose" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        <button type="button" className="btn ghost icon-btn chat-tool" onClick={() => fileInput.current?.click()} aria-label="Приложить файл или фото" title="Приложить файл или фото (можно перетащить в чат или вставить Ctrl+V)"><Paperclip size={19} /></button>
        <div className="chat-emoji-wrap">
          <button type="button" className={`btn ghost icon-btn chat-tool ${emojiOpen ? "on" : ""}`} onClick={() => setEmojiOpen((v) => !v)} aria-label="Эмодзи" aria-expanded={emojiOpen} title="Эмодзи"><Smile size={19} /></button>
          {emojiOpen && <EmojiPanel onPick={putEmoji} onClose={() => setEmojiOpen(false)} />}
        </div>
        <textarea ref={textRef} className="input" rows={1} placeholder={picked.length ? "Подпись (можно не писать)…" : "Сообщение…"} title="Enter — отправить, Shift+Enter — новая строка" aria-label="Сообщение" value={text} maxLength={2000}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { const fs = Array.from(e.clipboardData.files); if (fs.length) { e.preventDefault(); addFiles(fs); } }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
        <Button type="submit" variant="primary" icon={SendHorizontal} loading={sending} disabled={!text.trim() && picked.length === 0} aria-label="Отправить">Отправить</Button>
      </form>
      {viewing && createPortal(
        <div className="chat-lightbox" role="dialog" aria-label={viewing.name} onClick={() => setViewing(null)}>
          <img src={fileUrl(id, viewing)} alt={viewing.name} onClick={(e) => e.stopPropagation()} />
          <div className="chat-lightbox-bar" onClick={(e) => e.stopPropagation()}>
            <span>{viewing.name}</span>
            <a className="btn" href={fileUrl(id, viewing, "download")} download={viewing.name}><Download size={16} aria-hidden /> Скачать</a>
            <Button icon={X} onClick={() => setViewing(null)}>Закрыть</Button>
          </div>
        </div>,
        document.body,
      )}
      {adding && h && <AddPeople chatId={id} exclude={h.members.map((m) => m.user_id)} onClose={() => setAdding(false)} />}
    </>
  );
}

function usePeople() {
  return useQuery({ queryKey: ["chat-people"], queryFn: () => get<{ items: Person[] }>("/chats/people"), staleTime: 60_000 });
}

function PeoplePicker({ people, picked, onToggle, single }: { people: Person[]; picked: Set<number>; onToggle: (id: number) => void; single?: boolean }) {
  const [q, setQ] = useState("");
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return n ? people.filter((p) => p.name.toLowerCase().includes(n) || p.position.toLowerCase().includes(n)) : people;
  }, [people, q]);
  return (
    <div className="stack">
      <label className="chat-search"><Search size={15} aria-hidden /><input className="input" autoFocus placeholder="Фамилия, имя или должность" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      <div className="chat-people">
        {shown.length === 0 ? <p className="muted small" style={{ padding: 10 }}>Никого не нашлось</p> : shown.map((p) => (
          <button type="button" key={p.user_id} className={`chat-person ${picked.has(p.user_id) ? "on" : ""}`} onClick={() => onToggle(p.user_id)} aria-pressed={single ? undefined : picked.has(p.user_id)}>
            <span className="chat-ava sm" aria-hidden>{initials(p.name)}</span>
            <span className="chat-person-name">{p.name}{p.position && <span className="muted small"> · {p.position}</span>}</span>
            {!single && picked.has(p.user_id) && <Check size={16} aria-hidden className="chat-tick" />}
          </button>
        ))}
      </div>
    </div>
  );
}

function NewChat({ mode, onClose }: { mode: "direct" | "group"; onClose: () => void }) {
  const people = usePeople();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const open = async (body: () => Promise<{ id: number }>) => {
    setBusy(true); setErr("");
    try { const r = await body(); qc.invalidateQueries({ queryKey: ["chats"] }); onClose(); nav(`/chats/${r.id}`); }
    catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  const toggle = (uid: number) => {
    if (mode === "direct") { open(() => post<{ id: number }>("/chats/direct", { user_id: uid })); return; }
    setPicked((s) => { const n = new Set(s); if (n.has(uid)) n.delete(uid); else n.add(uid); return n; });
  };
  return (
    <Modal title={mode === "direct" ? "Кому написать" : "Новый общий чат"} onClose={onClose}
      footer={mode === "group" ? <><Button onClick={onClose}>Отмена</Button><Button variant="primary" loading={busy} disabled={!title.trim() || picked.size === 0}
        onClick={() => open(() => post<{ id: number }>("/chats/group", { title, user_ids: [...picked] }))}>Создать ({picked.size})</Button></> : undefined}>
      <div className="stack">
        {err && <Alert tone="error">{err}</Alert>}
        {mode === "group" && <Field label="Название чата"><input className="input" value={title} maxLength={80} placeholder="Например, Ремонт КАМАЗов" onChange={(e) => setTitle(e.target.value)} /></Field>}
        {people.isLoading ? <Spinner /> : <PeoplePicker people={people.data?.items ?? []} picked={picked} onToggle={toggle} single={mode === "direct"} />}
        {busy && mode === "direct" && <Spinner label="Открываю чат…" />}
      </div>
    </Modal>
  );
}

function AddPeople({ chatId, exclude, onClose }: { chatId: number; exclude: number[]; onClose: () => void }) {
  const people = usePeople();
  const qc = useQueryClient();
  const toast = useToast();
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const list = (people.data?.items ?? []).filter((p) => !exclude.includes(p.user_id));
  const save = async () => {
    setBusy(true);
    try {
      await post(`/chats/${chatId}/members`, { user_ids: [...picked] });
      qc.invalidateQueries({ queryKey: ["chat", chatId] }); toast.success("Участники добавлены"); onClose();
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Modal title="Добавить в чат" onClose={onClose}
      footer={<><Button onClick={onClose}>Отмена</Button><Button variant="primary" loading={busy} disabled={picked.size === 0} onClick={save}>Добавить ({picked.size})</Button></>}>
      {people.isLoading ? <Spinner /> : <PeoplePicker people={list} picked={picked}
        onToggle={(uid) => setPicked((s) => { const n = new Set(s); if (n.has(uid)) n.delete(uid); else n.add(uid); return n; })} />}
    </Modal>
  );
}

/** Панель эмодзи: группы вкладками, закрывается кликом мимо или Esc. */
function EmojiPanel({ onPick, onClose }: { onPick: (e: string) => void; onClose: () => void }) {
  const [tab, setTab] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest(".chat-emoji-wrap")) onClose(); };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("mousedown", out);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", out); document.removeEventListener("keydown", esc); };
  }, [onClose]);
  return (
    <div className="chat-emoji" ref={ref} role="dialog" aria-label="Эмодзи">
      <div className="chat-emoji-tabs">
        {EMOJI.map((g, i) => <button key={g.title} type="button" className={i === tab ? "on" : ""} onClick={() => setTab(i)}>{g.title}</button>)}
      </div>
      <div className="chat-emoji-grid">
        {EMOJI[tab].list.split(" ").filter(Boolean).map((e, i) => <button key={i} type="button" onClick={() => onPick(e)} aria-label={e}>{e}</button>)}
      </div>
    </div>
  );
}

/** Превью выбранной, но ещё не отправленной картинки. */
function LocalThumb({ file }: { file: File }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    const u = URL.createObjectURL(file);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);
  return url ? <img src={url} alt="" /> : null;
}
