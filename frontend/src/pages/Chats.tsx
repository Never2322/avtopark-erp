// «Чаты»: любой пользователь пишет любому. Слева список чатов, справа переписка. Новые сообщения подтягиваются сами
// раз в несколько секунд. На телефоне — либо список, либо открытый чат с кнопкой «назад».
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, BellRing, Camera, Check, CheckCheck, Crown, Download, FileText, Image as ImageIcon, Info, Lock, LogOut, Mic, Pause, Pencil, Phone, Pin, PinOff, Play, UserRound, UserMinus, MessageSquarePlus, MessagesSquare, Paperclip, Search, SendHorizontal, Trash2, UserPlus, Users, X } from "lucide-react";
import { api, errorText, get, post, put, upload, apiUrl } from "../api";
import { fmtSize } from "../format";
import { playSound } from "../sound";
import { enablePush, pushState } from "../push";
import { Ava, ProfileModal, useMyProfile } from "../components/ProfileEditor";
import { EmojiButton, insertAt } from "../components/EmojiPicker";
import { Alert, Button, Empty, Field, Modal, Spinner, useToast } from "../ui";

type ChatFile = { id: number; name: string; size: number; type: string; image: boolean; width: number | null; height: number | null; voice?: boolean; duration_ms?: number | null };
type Msg = { id: number; author_id: number | null; author: string; author_avatar?: boolean; mine: boolean; text: string; deleted: boolean; created_at: string; files: ChatFile[] };

const MAX_FILES = 10;
const MAX_FILE = 10 * 1024 * 1024;
const MAX_TOTAL = 50 * 1024 * 1024;
const fileUrl = (chat: number, f: ChatFile, mode: "" | "thumb" | "download" = "") => apiUrl(`/chats/${chat}/files/${f.id}${mode ? `?${mode}=1` : ""}`);
/** Подпись вложений для списка чатов, если текста нет. */
const mmss = (ms: number) => { const t = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const VOICE_MAX_MS = 5 * 60 * 1000;                     // запись останавливается сама через 5 минут
const filesLabel = (files: ChatFile[]) => files[0]?.voice ? `🎤 Голосовое ${mmss(files[0].duration_ms ?? 0)}` : (files.every((f) => f.image) ? (files.length > 1 ? `📷 Фото: ${files.length}` : "📷 Фото") : `📎 ${files.length > 1 ? `Файлов: ${files.length}` : files[0].name}`);

type ChatRow = { id: number; is_group: boolean; title: string; members: number; unread: number; last: Msg | null; updated_at: string; avatar_user_id: number | null; group_avatar: number | null; pinned: boolean };
type Member = { user_id: number; name: string; me: boolean; phone: string; avatar: boolean; position: string; owner: boolean; joined_at: string | null };
type Head = { id: number; is_group: boolean; title: string; can_write: boolean; can_manage: boolean; avatar_user_id: number | null; phone: string;
  pinned: boolean; group_avatar: number | null;
  position: string; created_at: string | null; created_by: string; members: Member[] };
type MediaItem = ChatFile & { message_id: number; author: string; created_at: string };
type Person = { user_id: number; name: string; position: string; phone: string; avatar: boolean };

const POLL_MS = 4000;
/** Адрес фото общего чата (номер файла — чтобы после смены фото браузер не показывал старое). */
const groupPhoto = (chatId: number, file: number | null) => (file ? apiUrl(`/chats/${chatId}/avatar?v=${file}`) : null);
// цвет имени автора в общем чате: у каждого свой и всегда один и тот же, как в Telegram
const NAME_COLORS = ["#e5737f", "#f0a35b", "#b38cf5", "#5fbf73", "#4fb3d9", "#5d9cf5", "#e57ab8", "#d0b048"];
const nameColor = (uid: number | null) => NAME_COLORS[Math.abs(uid ?? 0) % NAME_COLORS.length];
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

export function Chats() {
  const { id } = useParams();
  const chatId = id ? Number(id) : null;
  const [dialog, setDialog] = useState<"direct" | "group" | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const toast = useToast();
  const [pushOff, setPushOff] = useState(false);
  useEffect(() => { pushState().then((st) => setPushOff(st === "off")).catch(() => undefined); }, []);
  const [profileVer, setProfileVer] = useState(0);
  const [q, setQ] = useState("");
  const list = useQuery({ queryKey: ["chats"], queryFn: () => get<{ items: ChatRow[] }>("/chats"), refetchInterval: 10_000 });
  const me = useMyProfile();
  const [editProfile, setEditProfile] = useState(false);
  const needPhone = !!me.data && !me.data.phone;
  const rows = (list.data?.items ?? []).filter((c) => !q.trim() || c.title.toLowerCase().includes(q.trim().toLowerCase()));
  const togglePin = usePin();

  return (
    <div className={`chat-page ${chatId ? "has-open" : ""}`}>
      <aside className="chat-list card">
        <div className="chat-list-head">
          <h1><MessagesSquare size={20} aria-hidden /> Чаты</h1>
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="chat-me" onClick={() => setEditProfile(true)} title="Мой профиль в чатах: имя, телефон, фото" aria-label="Мой профиль в чатах">
              {me.data ? <Ava name={me.data.name} userId={me.data.avatar ? me.data.user_id : null} size="sm" ver={profileVer} /> : <UserRound size={16} />}
            </button>
            <Button variant="primary" size="sm" icon={MessageSquarePlus} onClick={() => setDialog("direct")}>Написать</Button>
            <Button size="sm" icon={Users} onClick={() => setDialog("group")} title="Общий чат на несколько человек">Общий</Button>
          </div>
        </div>
        {needPhone && <button type="button" className="chat-need-phone" onClick={() => setEditProfile(true)}><Phone size={15} aria-hidden /> Укажите свой номер телефона — без него сообщения не отправляются</button>}
        {pushOff && <button type="button" className="chat-push-hint" onClick={async () => {
          const err = await enablePush().catch((e) => errorText(e));
          if (err) toast.error(err); else { toast.success("Уведомления включены: сообщения придут, даже когда сайт закрыт"); setPushOff(false); }
        }}><BellRing size={15} aria-hidden /> Включить уведомления на это устройство</button>}
        {me.data?.limited && <p className="muted small chat-limited-note"><Lock size={13} aria-hidden /> Вы пишете только тем, кого выбрал администратор</p>}
        <label className="chat-search"><Search size={15} aria-hidden /><input className="input" placeholder="Найти чат" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <div className="chat-rows">
          {list.isLoading ? <Spinner /> : list.error ? <Alert tone="error">{errorText(list.error)}</Alert> : rows.length === 0 ? (
            <Empty icon={MessagesSquare} title={q ? "Ничего не нашлось" : "Чатов пока нет"}>{!q && "Нажмите «Написать» и выберите человека — ему придёт сообщение."}</Empty>
          ) : rows.map((c) => (
            <Link key={c.id} to={`/chats/${c.id}`} className={`chat-row ${c.id === chatId ? "on" : ""} ${c.unread ? "unread" : ""} ${c.pinned ? "pinned" : ""}`}
              onContextMenu={(e) => { e.preventDefault(); void togglePin(c.id, !c.pinned); }}>
              <Ava name={c.title} group={c.is_group} userId={c.avatar_user_id} ver={profileVer} groupPhoto={groupPhoto(c.id, c.group_avatar)} />
              <span className="chat-row-main">
                <span className="chat-row-top"><strong>{c.title}</strong>{c.pinned && <Pin size={12} className="chat-pin-mark" aria-label="Закреплён" />}<span className="chat-when">{shortWhen(c.last?.created_at ?? c.updated_at)}</span></span>
                <span className="chat-row-bottom">
                  <span className="chat-preview">
                    {c.last ? <>{c.last.mine ? "Вы: " : c.is_group && c.last.author ? `${c.last.author.split(" ")[0]}: ` : ""}{c.last.deleted ? <i>сообщение удалено</i> : c.last.text || (c.last.files?.length ? filesLabel(c.last.files) : "")}</> : <i>сообщений пока нет</i>}
                  </span>
                  {c.unread > 0 && <span className="count" title="Непрочитанные">{c.unread}</span>}
                </span>
              </span>
              <button type="button" className="chat-row-pin" title={c.pinned ? "Открепить" : "Закрепить вверху списка"} aria-label={c.pinned ? `Открепить: ${c.title}` : `Закрепить: ${c.title}`}
                onClick={(e) => { e.preventDefault(); e.stopPropagation(); void togglePin(c.id, !c.pinned); }}>
                {c.pinned ? <PinOff size={14} /> : <Pin size={14} />}
              </button>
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
      {(editProfile || (needPhone && !dismissed)) && me.data && <ProfileModal profile={me.data} required={needPhone}
        onClose={() => { setEditProfile(false); setDismissed(true); setProfileVer(Date.now()); }} />}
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
  const [info, setInfo] = useState(false);
  const [picked, setPicked] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<ChatFile | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const rec = useVoiceRecorder();
  const sendVoice = async () => {
    const r = await rec.stop();
    if (!r) return;
    if (r.ms < 700) { toast.error("Слишком коротко: удерживайте запись хотя бы секунду"); return; }
    setSending(true);
    try {
      const form = new FormData();
      form.append("voice", r.blob, `voice.${r.ext}`);
      form.append("duration_ms", String(Math.round(r.ms)));
      const m = await upload<Msg>(`/chats/${id}/messages/voice`, form);
      scrollMode.current = { kind: "bottom" };
      append([m]); readSent.current = m.id;
      qc.invalidateQueries({ queryKey: ["chats"] });
    } catch (e) { toast.error(errorText(e)); } finally { setSending(false); }
  };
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
        if (r.items.length) {
          if (nearBottom()) scrollMode.current = { kind: "bottom" };
          append(r.items);
          if (r.items.some((x) => !x.mine)) playSound("message");          // собеседник написал в открытый чат
        }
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
  const putEmoji = (e: string) => { const next = insertAt(textRef.current, text, e, 2000); if (next !== null) setText(next); };
  const togglePin = usePin();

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
        <button type="button" className="chat-head-who" onClick={() => setInfo(true)} disabled={!h}
          title={h?.is_group ? "Участники, фото и файлы чата" : "Профиль, фото и файлы"}>
          <Ava name={h?.title ?? ""} group={h?.is_group} userId={h?.avatar_user_id} groupPhoto={h ? groupPhoto(h.id, h.group_avatar) : null} />
          <span className="chat-head-title">
            <strong>{h?.title ?? "…"}</strong>
            {h && !h.is_group && <span className="muted small">{[h.position, h.phone].filter(Boolean).join(" · ") || "Профиль, фото и файлы"}</span>}
            {h?.is_group && <span className="muted small">{members(h.members.length)} · {h.members.map((m) => (m.me ? "вы" : m.name.split(" ")[0])).join(", ")}</span>}
          </span>
        </button>
        {h && !h.is_group && h.phone && (
          <a className="btn ghost icon-btn" href={telHref(h.phone)} aria-label={`Позвонить: ${h.phone}`} title={`Позвонить: ${h.phone}`}><Phone size={17} /></a>
        )}
        {h && <Button size="sm" variant="ghost" icon={h.pinned ? PinOff : Pin} onClick={() => void togglePin(h.id, !h.pinned)}
          aria-label={h.pinned ? "Открепить чат" : "Закрепить чат"} title={h.pinned ? "Открепить" : "Закрепить вверху списка"} />}
        {h?.is_group && <Button size="sm" icon={UserPlus} onClick={() => setAdding(true)} className="hide-sm">Добавить</Button>}
        {h && <Button size="sm" variant="ghost" icon={Info} onClick={() => setInfo(true)} aria-label="Информация о чате" title="Информация о чате" />}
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
            const next = msgs[i + 1];
            const lastOfRun = !next || next.author_id !== m.author_id || dayKey(next.created_at) !== dayKey(m.created_at);
            const showWho = !!h?.is_group && !m.mine;
            return (
              <div key={m.id}>
                {newDay && <div className="chat-day"><span>{dayLabel(m.created_at)}</span></div>}
                <div className={`chat-msg ${m.mine ? "mine" : ""} ${sameAuthor ? "cont" : ""} ${showWho ? "who" : ""}`}>
                  {showWho && (lastOfRun
                    ? <span className="chat-msg-ava" title={m.author}><Ava name={m.author} userId={m.author_avatar ? m.author_id : null} size="sm" /></span>
                    : <span className="chat-msg-ava" aria-hidden />)}
                  <div className="chat-bubble">
                    {showWho && !sameAuthor && <span className="chat-author" style={{ color: nameColor(m.author_id) }}>{m.author}</span>}
                    {!m.deleted && m.files?.some((f) => f.image) && (
                      <div className={`chat-photos n${Math.min(m.files.filter((f) => f.image).length, 3)}`}>
                        {m.files.filter((f) => f.image).map((f) => (
                          <button type="button" key={f.id} className="chat-photo" onClick={() => setViewing(f)} aria-label={`Открыть фото ${f.name}`}>
                            <img src={fileUrl(id, f, "thumb")} alt={f.name} loading="lazy" />
                          </button>
                        ))}
                      </div>
                    )}
                    {!m.deleted && m.files?.filter((f) => f.voice).map((f) => <VoicePlayer key={f.id} src={fileUrl(id, f)} durationMs={f.duration_ms ?? 0} seed={f.id} mine={m.mine} />)}
                    {!m.deleted && m.files?.filter((f) => !f.image && !f.voice).map((f) => (
                      <a key={f.id} className="chat-doc" href={fileUrl(id, f, "download")} download={f.name} title="Скачать">
                        <span className="chat-doc-ico" aria-hidden><FileText size={18} /></span>
                        <span className="chat-doc-main"><span className="chat-doc-name">{f.name}</span><span className="chat-doc-size">{fmtSize(f.size)}</span></span>
                        <Download size={16} aria-hidden />
                      </a>
                    ))}
                    {m.deleted ? <i className="muted">Сообщение удалено</i> : m.text && <span className="chat-text"><Linkified text={m.text} /></span>}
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
      {h && !h.can_write ? (
        <div className="chat-compose chat-cant"><Lock size={16} aria-hidden /> Писать в этот чат нельзя: вам можно писать только тем, кого выбрал администратор</div>
      ) : rec.state === "recording" ? (
        <div className="chat-compose chat-recording" role="status" aria-live="polite">
          <span className="rec-dot" aria-hidden /> <span className="rec-time">{mmss(rec.ms)}</span>
          <span className="rec-bars" aria-hidden>{Array.from({ length: 28 }, (_, i) => <i key={i} style={{ animationDelay: `${(i % 7) * 0.09}s` }} />)}</span>
          <span className="muted small rec-hint">Идёт запись</span>
          <Button variant="ghost" icon={Trash2} onClick={() => rec.cancel()}>Отмена</Button>
          <Button variant="primary" icon={SendHorizontal} loading={sending} onClick={sendVoice}>Отправить</Button>
        </div>
      ) : (
      <form className="chat-compose" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }} />
        <button type="button" className="btn ghost icon-btn chat-tool" onClick={() => fileInput.current?.click()} aria-label="Приложить файл или фото" title="Приложить файл или фото (можно перетащить в чат или вставить Ctrl+V)"><Paperclip size={19} /></button>
        <EmojiButton onPick={putEmoji} />
        <textarea ref={textRef} className="input" rows={1} placeholder={picked.length ? "Подпись (можно не писать)…" : "Сообщение…"} title="Enter — отправить, Shift+Enter — новая строка" aria-label="Сообщение" value={text} maxLength={2000}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { const fs = Array.from(e.clipboardData.files); if (fs.length) { e.preventDefault(); addFiles(fs); } }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
        {!text.trim() && picked.length === 0 && rec.supported ? (
          <Button type="button" variant="primary" icon={Mic} loading={sending} onClick={async () => { const err = await rec.start(VOICE_MAX_MS, sendVoice); if (err) toast.error(err); }}
            aria-label="Записать голосовое" title="Записать голосовое сообщение">Голосовое</Button>
        ) : (
          <Button type="submit" variant="primary" icon={SendHorizontal} loading={sending} disabled={!text.trim() && picked.length === 0} aria-label="Отправить">Отправить</Button>
        )}
      </form>
      )}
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
      {info && h && !adding && (
        <ChatInfo head={h} onClose={() => setInfo(false)} onAdd={() => setAdding(true)} onLeave={leave} onView={(f) => { setInfo(false); setViewing(f); }} />
      )}
    </>
  );
}

/** «1 участник», «3 участника», «5 участников». */
function members(n: number) {
  const d = n % 10, h = n % 100;
  return `${n} ${d === 1 && h !== 11 ? "участник" : d >= 2 && d <= 4 && (h < 12 || h > 14) ? "участника" : "участников"}`;
}
const dateRu = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "long", year: "numeric" }) : "");
const telHref = (phone: string) => `tel:${phone.replace(/[^\d+]/g, "")}`;

type InfoTab = "members" | "photo" | "file" | "voice";
const MEDIA_LIMIT = 300;

/** Информация о чате, как в Telegram: кто в чате, фото, файлы и голосовые. Создатель общего чата переименовывает его и убирает людей. */
function ChatInfo({ head: h, onClose, onAdd, onLeave, onView }: {
  head: Head; onClose: () => void; onAdd: () => void; onLeave: () => void; onView: (f: ChatFile) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const [tab, setTab] = useState<InfoTab>(h.is_group ? "members" : "photo");
  const [q, setQ] = useState("");
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const other = h.is_group ? null : h.members.find((m) => !m.me) ?? null;
  const media = useQuery({ queryKey: ["chat-media", h.id, tab], enabled: tab !== "members",
    queryFn: () => get<{ items: MediaItem[] }>(`/chats/${h.id}/media?kind=${tab}`) });
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase();
    return n ? h.members.filter((m) => m.name.toLowerCase().includes(n) || m.position.toLowerCase().includes(n)) : h.members;
  }, [h.members, q]);
  const refresh = () => { qc.invalidateQueries({ queryKey: ["chat", h.id] }); qc.invalidateQueries({ queryKey: ["chats"] }); };

  const rename = async () => {
    if (renaming === null) return;
    setBusy(true);
    try { await put(`/chats/${h.id}`, { title: renaming }); refresh(); setRenaming(null); toast.success("Чат переименован"); }
    catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const remove = async (m: Member) => {
    if (!window.confirm(`Убрать из чата: ${m.name}? Вернуть сможет любой участник через «Добавить».`)) return;
    try { await api("DELETE", `/chats/${h.id}/members/${m.user_id}`); refresh(); toast.success(`${m.name} больше не в чате`); }
    catch (e) { toast.error(errorText(e)); }
  };
  const write = async (m: Member) => {
    try { const r = await post<{ id: number }>("/chats/direct", { user_id: m.user_id }); qc.invalidateQueries({ queryKey: ["chats"] }); onClose(); nav(`/chats/${r.id}`); }
    catch (e) { toast.error(errorText(e)); }
  };

  const tabs: { id: InfoTab; label: string }[] = [
    ...(h.is_group ? [{ id: "members" as const, label: "Участники" }] : []),
    { id: "photo", label: "Фото" }, { id: "file", label: "Файлы" }, { id: "voice", label: "Голосовые" },
  ];
  const items = media.data?.items ?? [];
  return (
    <Modal title={h.is_group ? "Информация о группе" : "Информация о собеседнике"} onClose={onClose}>
      <div className="chat-info">
        <div className="chat-info-hero">
          {h.is_group && h.can_manage ? (
            <GroupPhoto head={h} onChanged={refresh} />
          ) : <Ava name={h.title} group={h.is_group} userId={h.avatar_user_id} size="lg" groupPhoto={groupPhoto(h.id, h.group_avatar)} />}
          {renaming !== null ? (
            <form className="chat-info-rename" onSubmit={(e) => { e.preventDefault(); void rename(); }}>
              <input className="input" autoFocus value={renaming} maxLength={80} aria-label="Название чата" onChange={(e) => setRenaming(e.target.value)} />
              <Button type="submit" variant="primary" size="sm" loading={busy} disabled={!renaming.trim()}>Сохранить</Button>
              <Button size="sm" variant="ghost" onClick={() => setRenaming(null)}>Отмена</Button>
            </form>
          ) : (
            <h3 className="chat-info-title">
              <span>{h.title}</span>
              {h.can_manage && <button type="button" className="btn ghost icon-btn" onClick={() => setRenaming(h.title)} aria-label="Переименовать чат" title="Переименовать"><Pencil size={15} /></button>}
            </h3>
          )}
          <div className="muted small">
            {h.is_group
              ? <>{members(h.members.length)}{h.created_at && <> · создан {dateRu(h.created_at)}{h.created_by && <>, {h.created_by}</>}</>}</>
              : other?.position || "Личная переписка"}
          </div>
          {other?.phone && <a className="chat-info-phone" href={telHref(other.phone)}><Phone size={15} aria-hidden /> {other.phone}</a>}
          {h.is_group && (
            <div className="chat-info-actions">
              <Button size="sm" icon={UserPlus} onClick={onAdd}>Добавить</Button>
              <Button size="sm" variant="ghost" icon={LogOut} onClick={onLeave}>Выйти из чата</Button>
            </div>
          )}
        </div>

        <div className="chat-info-tabs" role="tablist" aria-label="Что показать">
          {tabs.map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""} onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </div>

        {tab === "members" ? (
          <div className="chat-info-list">
            {h.members.length > 6 && (
              <label className="chat-search"><Search size={15} aria-hidden /><input className="input" placeholder="Найти участника" value={q} onChange={(e) => setQ(e.target.value)} /></label>
            )}
            {shown.map((m) => (
              <div key={m.user_id} className="chat-member">
                <Ava name={m.name} userId={m.avatar ? m.user_id : null} size="sm" />
                <div className="chat-member-who">
                  <div className="chat-member-name">
                    <span>{m.name}</span>
                    {m.owner && <span className="chat-tag owner" title="Создатель чата"><Crown size={11} aria-hidden /> создатель</span>}
                    {m.me && <span className="chat-tag">вы</span>}
                  </div>
                  {(m.position || (m.joined_at && !m.owner)) && (
                    <div className="muted small">
                      {[m.position, m.joined_at && !m.owner ? `в чате с ${new Date(m.joined_at).toLocaleDateString("ru-RU")}` : ""].filter(Boolean).join(" · ")}
                    </div>
                  )}
                  {m.phone && <a className="chat-member-phone small" href={telHref(m.phone)}><Phone size={11} aria-hidden /> {m.phone}</a>}
                </div>
                {!m.me && (
                  <button type="button" className="btn ghost icon-btn" onClick={() => write(m)} aria-label={`Написать лично: ${m.name}`} title="Написать лично">
                    <MessageSquarePlus size={16} />
                  </button>
                )}
                {!m.me && h.can_manage && (
                  <button type="button" className="btn ghost icon-btn chat-member-remove" onClick={() => remove(m)} aria-label={`Убрать из чата: ${m.name}`} title="Убрать из чата">
                    <UserMinus size={16} />
                  </button>
                )}
              </div>
            ))}
            {shown.length === 0 && <p className="muted small">Никого не нашлось</p>}
          </div>
        ) : media.isLoading ? <Spinner /> : media.error ? <Alert tone="error">{errorText(media.error)}</Alert> : items.length === 0 ? (
          <Empty icon={tab === "photo" ? ImageIcon : tab === "voice" ? Mic : FileText}
            title={tab === "photo" ? "Фото пока нет" : tab === "voice" ? "Голосовых пока нет" : "Файлов пока нет"}>
            Всё, что пришлют в этот чат, соберётся здесь.
          </Empty>
        ) : tab === "photo" ? (
          <div className="chat-info-photos">
            {items.map((f) => (
              <button key={`${f.message_id}-${f.id}`} type="button" onClick={() => onView(f)}
                title={`${f.author}, ${new Date(f.created_at).toLocaleString("ru-RU")}`} aria-label={`Открыть фото ${f.name}`}>
                <img src={fileUrl(h.id, f, "thumb")} alt="" loading="lazy" />
              </button>
            ))}
          </div>
        ) : tab === "file" ? (
          <div className="chat-info-list">
            {items.map((f) => (
              <a key={`${f.message_id}-${f.id}`} className="chat-info-file" href={fileUrl(h.id, f, "download")} download={f.name}>
                <span className="chat-info-file-ico"><FileText size={18} aria-hidden /></span>
                <span className="chat-member-who">
                  <span className="chat-member-name"><span>{f.name}</span></span>
                  <span className="muted small">{fmtSize(f.size)} · {f.author} · {shortWhen(f.created_at)}</span>
                </span>
                <Download size={16} aria-hidden className="muted" />
              </a>
            ))}
          </div>
        ) : (
          <div className="chat-info-list">
            {items.map((f) => (
              <div key={`${f.message_id}-${f.id}`} className="chat-info-voice">
                <div className="muted small">{f.author} · {shortWhen(f.created_at)}</div>
                <VoicePlayer src={fileUrl(h.id, f)} durationMs={f.duration_ms ?? 0} seed={f.id} mine={false} />
              </div>
            ))}
          </div>
        )}
        {tab !== "members" && items.length >= MEDIA_LIMIT && <p className="muted small">Показаны последние {MEDIA_LIMIT}.</p>}
      </div>
    </Modal>
  );
}

/** Закрепить или открепить чат: список и шапка обновляются сразу. */
function usePin() {
  const qc = useQueryClient();
  const toast = useToast();
  return async (chatId: number, pinned: boolean) => {
    try {
      await put(`/chats/${chatId}/pin`, { pinned });
      qc.invalidateQueries({ queryKey: ["chats"] }); qc.invalidateQueries({ queryKey: ["chat", chatId] });
      toast.success(pinned ? "Чат закреплён вверху списка" : "Чат откреплён");
    } catch (e) { toast.error(errorText(e)); }
  };
}

/** Фото общего чата: нажать на круг — выбрать картинку; рядом — убрать фото. */
function GroupPhoto({ head: h, onChanged }: { head: Head; onChanged: () => void }) {
  const toast = useToast();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith("image/")) { toast.error("Выберите картинку: JPG, PNG или WebP"); return; }
    if (file.size > MAX_FILE) { toast.error("Картинка больше 10 МБ"); return; }
    setBusy(true);
    try { const form = new FormData(); form.append("file", file, file.name); await upload(`/chats/${h.id}/avatar`, form); onChanged(); toast.success("Фото чата обновлено"); }
    catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  const drop = async () => {
    setBusy(true);
    try { await api("DELETE", `/chats/${h.id}/avatar`); onChanged(); } catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <div className="chat-info-photo">
      <button type="button" className={`pf-photo ${busy ? "busy" : ""}`} onClick={() => input.current?.click()} disabled={busy}
        title={h.group_avatar ? "Сменить фото чата" : "Поставить фото чата"} aria-label={h.group_avatar ? "Сменить фото чата" : "Поставить фото чата"}>
        <Ava name={h.title} group userId={null} size="lg" groupPhoto={groupPhoto(h.id, h.group_avatar)} />
        <span className="chat-info-photo-cam" aria-hidden><Camera size={15} /></span>
      </button>
      {h.group_avatar && <button type="button" className="btn ghost small chat-info-photo-drop" onClick={drop} disabled={busy}>Убрать фото</button>}
      <input ref={input} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ""; }} />
    </div>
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
            <Ava name={p.name} userId={p.avatar ? p.user_id : null} size="sm" />
            <span className="chat-person-name">{p.name}{p.position && <span className="muted small"> · {p.position}</span>}{p.phone && <span className="muted small chat-person-phone">{p.phone}</span>}</span>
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

/** Запись голоса с микрофона: формат выбирается тот, что умеет браузер (WebM/Opus, на iPhone — MP4). */
function useVoiceRecorder() {
  const [state, setState] = useState<"idle" | "recording">("idle");
  const [ms, setMs] = useState(0);
  const mr = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const started = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const limit = useRef<number | undefined>(undefined);
  const done = useRef<((r: { blob: Blob; ms: number; ext: string } | null) => void) | null>(null);
  const supported = typeof window !== "undefined" && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== "undefined";

  const cleanup = () => {
    window.clearInterval(timer.current); window.clearTimeout(limit.current);
    mr.current?.stream.getTracks().forEach((t) => t.stop());
    mr.current = null; setState("idle"); setMs(0);
  };
  useEffect(() => () => { if (mr.current && mr.current.state !== "inactive") { done.current = null; mr.current.stop(); } cleanup(); }, []);

  const start = async (maxMs: number, onLimit: () => void): Promise<string | null> => {
    if (!supported) return "Этот браузер не умеет записывать голос";
    let stream: MediaStream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { return "Нет доступа к микрофону: разрешите его в браузере (значок замка или микрофона в адресной строке)"; }
    const type = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus", "audio/webm"].find((t) => MediaRecorder.isTypeSupported(t)) ?? "";
    const r = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 32000 } : undefined);
    chunks.current = [];
    r.ondataavailable = (e) => { if (e.data.size) chunks.current.push(e.data); };
    r.onstop = () => {
      const mime = r.mimeType || type || "audio/webm";
      const blob = new Blob(chunks.current, { type: mime });
      const ext = mime.includes("mp4") ? "m4a" : mime.includes("ogg") ? "ogg" : "webm";
      const took = Date.now() - started.current;
      cleanup();
      done.current?.({ blob, ms: took, ext });
      done.current = null;
    };
    mr.current = r;
    started.current = Date.now();
    r.start(250);
    setState("recording");
    timer.current = window.setInterval(() => setMs(Date.now() - started.current), 200);
    limit.current = window.setTimeout(onLimit, maxMs);
    return null;
  };
  const stop = () => new Promise<{ blob: Blob; ms: number; ext: string } | null>((resolve) => {
    if (!mr.current || mr.current.state === "inactive") { resolve(null); return; }
    done.current = resolve;
    mr.current.stop();
  });
  const cancel = () => { if (mr.current && mr.current.state !== "inactive") { done.current = null; mr.current.stop(); } else cleanup(); };
  return { state, ms, supported, start, stop, cancel };
}

/** Проигрыватель голосового: кнопка, «волна» с прогрессом (по ней можно перемотать) и время. */
function VoicePlayer({ src, durationMs, seed, mine }: { src: string; durationMs: number; seed: number; mine: boolean }) {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [pos, setPos] = useState(0);
  const total = durationMs / 1000;
  // «волна» одинаковая у одного и того же сообщения: высоты столбиков из его номера
  const bars = useMemo(() => Array.from({ length: 36 }, (_, i) => 25 + Math.round(Math.abs(Math.sin(seed * 12.9898 + i * 1.7) * 43758.5453) % 1 * 75)), [seed]);
  const frac = total ? Math.min(1, pos / total) : 0;
  const toggle = () => { const a = audio.current; if (!a) return; if (a.paused) { a.play().catch(() => setPlaying(false)); } else a.pause(); };
  const seek = (e: React.MouseEvent<HTMLDivElement>) => {
    const a = audio.current; if (!a || !total) return;
    const box = e.currentTarget.getBoundingClientRect();
    a.currentTime = Math.max(0, Math.min(total, ((e.clientX - box.left) / box.width) * total));
    setPos(a.currentTime);
  };
  return (
    <div className={`voice ${mine ? "mine" : ""}`}>
      <button type="button" className="voice-btn" onClick={toggle} aria-label={playing ? "Пауза" : "Прослушать голосовое"}>{playing ? <Pause size={18} /> : <Play size={18} />}</button>
      <div className="voice-wave" onClick={seek} role="slider" aria-label="Перемотка" aria-valuemin={0} aria-valuemax={Math.round(total)} aria-valuenow={Math.round(pos)} tabIndex={-1}>
        {bars.map((h, i) => <i key={i} className={i / bars.length < frac ? "on" : ""} style={{ height: `${h}%` }} />)}
      </div>
      <span className="voice-time">{mmss((playing || pos ? pos : total) * 1000)}</span>
      <audio ref={audio} src={src} preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setPos(0); }} onTimeUpdate={(e) => setPos(e.currentTarget.currentTime)} />
    </div>
  );
}


// ссылки в сообщениях: http(s)://… и www.… становятся кликабельными (открываются в новой вкладке)
const URL_RE = /(https?:\/\/[^\s<>"']+|www\.[^\s<>"']+)/gi;
function Linkified({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    const tail = url.match(/[.,!?;:)»"']+$/)?.[0] ?? "";              // знак препинания после ссылки — не часть ссылки
    if (tail && !(tail === ")" && url.includes("("))) url = url.slice(0, -tail.length);
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    const href = url.toLowerCase().startsWith("www.") ? `https://${url}` : url;
    parts.push(<a key={at} href={href} target="_blank" rel="noopener noreferrer nofollow" className="chat-link" onClick={(e) => e.stopPropagation()}>{url}</a>);
    last = at + url.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
