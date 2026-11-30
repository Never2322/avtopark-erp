import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, CalendarRange, Fuel as FuelIcon, MessagesSquare, NotebookPen, ReceiptText, Settings2, Signpost, Table2, Timer, UserPlus, Wallet as WalletIcon, Weight } from "lucide-react";
import { put } from "../api";
import { Button, Modal } from "../ui";
import { AlertTriangle, ArrowDown, ArrowUp, BellRing, CalendarCheck, CalendarClock, CheckCircle2, ClipboardCheck, ClipboardList, Cog, Droplets, Fuel, Gavel, Hammer, History, Package, PackageSearch, PieChart, Plus, Recycle, Scissors, ShieldCheck, ShoppingBag, Truck, Wallet, Wrench } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { get } from "../api";
import { useAuth } from "../auth";
import { useEntityParam } from "../hooks";
import { fmtDateTime, fmtNum, plural } from "../format";
import { Alert, Card, Empty, Priority, QueryState, RequestStatus, Tone } from "../ui";

interface Dash {
  date: string;
  vehicles: { total: number; attention: number; by_status: { code: string; label: string; count: number }[] } | null;
  requests: { open: number; urgent: number; overdue: number; awaiting_approval: number;
    latest: { id: number; number: number; title: string; status: string; status_label: string; priority: string; priority_label: string; plate: string }[] } | null;
  waybills: { open: number; drafts: number; today: number; forgotten: number; open_list: { id: number; number_label: string; plate: string; driver: string; opened_at: string }[] } | null;
  jobs: { today: number; open: number; done: number; stale: number; own: boolean } | null;
  audit: { latest: { id: number; at: string; user_login: string; action_label: string }[] } | null;
  expenses: { months: { label: string; fuel: number; repair: number; other: number; total: number }[]; month_total: number; prev_total: number; delta_pct: number | null } | null;
  maintenance: { soon: number; items: { id: number; vehicle_id: number; plate: string; name: string; kind_label: string; work: string; level: string; left_text: string; due_date: string | null }[] } | null;
  osago: { soon: number; expired: number; total: number; days: number; items: { vehicle_id: number; plate: string; name: string; until: string; level: string; left_text: string }[] } | null;
  fines: { unpaid: number; unpaid_total: number; overdue: number; soon: number; days: number;
    items: { id: number; vehicle_id: number; plate: string; amount: number; resolution_number: string; deadline: string | null; payer: string; discount: boolean; level: string; left_text: string }[] } | null;
  orders: { active: number; month_total: number; month_count: number; prev_total: number; delta_pct: number | null } | null;
  reminders: { total: number; due: number; items: { source_label: string; level: string; tone: string; left_text: string; title: string; subject: string; url: string }[] } | null;
  garbage: { month: string; trips: number; tons: number; cost: number; fot: number | null; fr: number | null; today_tons: number; pending: number;
    trucks: { plate: string; trips: number; tons: number }[] } | null;
  costs: { code: string; label: string; to: string; month_total: number; prev_total: number; delta_pct: number | null }[] | null;
}

// окошки расходов за месяц по статьям: значок и цвет у каждой статьи свой
const COST_LOOK: Record<string, { icon: LucideIcon; tone: "mint" | "success" | "error" | "warning" | "info" }> = {
  fuel: { icon: Fuel, tone: "warning" }, parts: { icon: Cog, tone: "info" }, fluids: { icon: Droplets, tone: "mint" },
  consumables: { icon: Package, tone: "success" }, bags: { icon: ShoppingBag, tone: "info" }, trimmers: { icon: Scissors, tone: "success" },
  tools: { icon: Hammer, tone: "warning" },
};

/** Рост расходов к прошлому месяцу: больше — красным, меньше — зелёным. */
function Delta({ pct }: { pct: number | null }) {
  if (pct === null) return <>в прошлом месяце не было</>;
  return <span className={pct > 0 ? "bad" : "good"}>{pct > 0 ? <ArrowUp size={13} aria-hidden /> : <ArrowDown size={13} aria-hidden />} {pct > 0 ? "+" : ""}{pct}% к прошлому месяцу</span>;
}

/** Сколько колонок в сетке и сколько клеток свободно в её последнем ряду: украшение растягивается ровно на них. */
function useRestOfRow(ref: React.RefObject<HTMLElement | null>) {
  const [span, setSpan] = useState(1);
  useLayoutEffect(() => {
    const el = ref.current, grid = el?.parentElement;
    if (!el || !grid) return;
    const measure = () => {
      const css = getComputedStyle(grid);
      const tracks = css.gridTemplateColumns.split(" ").filter(Boolean);
      const cols = tracks.length || 1;
      const colW = parseFloat(tracks[0]) || 1, gap = parseFloat(css.columnGap) || 0;
      // раскладываем карточки по рядам так же, как сетка: широкая карточка («Быстрые действия») занимает несколько клеток
      let pos = 0;
      for (const c of Array.from(grid.children)) {
        if (c === el) continue;
        const cells = Math.min(cols, Math.max(1, Math.round(((c as HTMLElement).offsetWidth + gap) / (colW + gap))));
        if (pos + cells > cols) pos = 0;
        pos = (pos + cells) % cols;
      }
      setSpan(pos ? cols - pos : cols);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(grid);
    return () => ro.disconnect();
  }, [ref]);
  return span;
}

/** Новогодняя ёлка с гирляндой, звездой и снегом и отсчётом до Нового года (с 15 ноября по 15 января). */
function NewYearTile({ today }: { today: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const span = useRestOfRow(ref);
  const d = new Date(`${today}T12:00:00Z`);
  const year = d.getUTCMonth() === 0 ? d.getUTCFullYear() : d.getUTCFullYear() + 1;
  const left = Math.round((Date.UTC(year, 0, 1) - Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) / 86_400_000);
  // гирлянда: огоньки по ярусам ёлки
  const lights: [number, number][] = [[100, 58], [88, 74], [112, 76], [78, 96], [100, 100], [124, 98], [70, 120], [92, 124], [114, 124], [134, 120],
    [62, 146], [84, 150], [108, 152], [132, 148], [148, 142]];
  const flakes = Array.from({ length: 22 }, (_, i) => ({ x: (i * 37) % 100, d: 6 + (i % 5) * 1.7, delay: -((i * 1.3) % 9), r: 1 + (i % 3) * 0.6 }));
  return (
    <div ref={ref} className="card ny-tile" style={{ gridColumn: `span ${span}` }}>
      <div className="ny-snow" aria-hidden>{flakes.map((f, i) => <i key={i} style={{ left: `${f.x}%`, width: f.r * 2, height: f.r * 2, animationDuration: `${f.d}s`, animationDelay: `${f.delay}s` }} />)}</div>
      <svg viewBox="0 0 200 200" className="ny-tree" aria-hidden>
        <defs>
          <linearGradient id="ny-g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#2fd38a" /><stop offset="1" stopColor="#0d6b46" /></linearGradient>
        </defs>
        <ellipse cx="100" cy="186" rx="62" ry="7" className="ny-ground" />
        <rect x="92" y="164" width="16" height="20" rx="2" className="ny-trunk" />
        <polygon points="100,40 136,96 64,96" fill="url(#ny-g)" className="ny-layer" />
        <polygon points="100,62 148,128 52,128" fill="url(#ny-g)" className="ny-layer" />
        <polygon points="100,90 162,168 38,168" fill="url(#ny-g)" className="ny-layer" />
        <path d="M74,92 Q100,106 128,90 M62,122 Q100,140 140,120 M50,160 Q100,178 154,156" className="ny-tinsel" />
        {lights.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="3.4" className={`ny-light c${i % 4}`} style={{ animationDelay: `${(i % 5) * 0.35}s` }} />)}
        <g className="ny-star" transform="translate(100 36)"><polygon points="0,-14 4,-4 14,-4 6,3 9,13 0,7 -9,13 -6,3 -14,-4 -4,-4" /></g>
        <rect x="56" y="170" width="20" height="14" rx="2" className="ny-gift a" /><rect x="124" y="172" width="18" height="12" rx="2" className="ny-gift b" />
        <path d="M66,170 v14 M56,177 h20 M133,172 v12 M124,178 h18" className="ny-ribbon" />
      </svg>
      <div className="ny-text">
        {left > 0 ? <><span className="ny-kicker">До Нового года</span><strong className="ny-count">{left}</strong><span className="ny-sub">{plural(left, "день", "дня", "дней")} · встречаем {year}-й</span></>
          : <><span className="ny-kicker">С Новым годом!</span><strong className="ny-count">{year}</strong><span className="ny-sub">пусть техника не ломается</span></>}
      </div>
    </div>
  );
}

/** Украшение на свободное место: ночной город и неоновый мусоровоз, который едет по дороге. */
function RoadDeco({ span }: { span: number }) {
  return (
    <div className="card cost-deco" style={{ gridColumn: `span ${span}` }} aria-hidden>
      <svg viewBox="0 0 480 150" preserveAspectRatio="xMidYMax slice" className="road-svg">
        <defs>
          <linearGradient id="rd-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="rgb(var(--glow))" stopOpacity="0.16" /><stop offset="1" stopColor="rgb(var(--glow))" stopOpacity="0" /></linearGradient>
          <linearGradient id="rd-beam" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor="#fff6c8" stopOpacity="0.55" /><stop offset="1" stopColor="#fff6c8" stopOpacity="0" /></linearGradient>
        </defs>
        <rect width="480" height="150" fill="url(#rd-sky)" />
        <g className="rd-city">
          {[[10, 62, 28], [42, 40, 22], [68, 78, 30], [104, 52, 18], [126, 30, 26], [158, 66, 34], [198, 44, 20], [222, 84, 28], [256, 36, 24], [286, 58, 30],
            [322, 72, 22], [348, 46, 32], [386, 88, 24], [414, 54, 28], [446, 70, 30]].map(([x, h, w], i) => (
            <g key={i}>
              <rect x={x} y={112 - h} width={w} height={h} className="rd-house" />
              {Array.from({ length: Math.floor(h / 14) }).map((_, j) => <rect key={j} x={x + 5 + ((i + j) % 2) * (w / 2 - 4)} y={112 - h + 6 + j * 14} width="4" height="4" className={`rd-win ${(i * 3 + j) % 4 === 0 ? "blink" : ""}`} style={{ animationDelay: `${(i + j) % 5}s` }} />)}
            </g>
          ))}
        </g>
        <line x1="0" y1="113" x2="480" y2="113" className="rd-edge" />
        <line x1="0" y1="133" x2="480" y2="133" className="rd-dash" />
        <g className="rd-truck">
          <polygon points="86,96 140,104 140,116 86,116" fill="url(#rd-beam)" />
          <rect x="0" y="80" width="54" height="30" rx="3" className="rd-body" />
          <path d="M54,88 h16 l12,10 v12 h-28z" className="rd-cab" />
          <rect x="60" y="91" width="9" height="7" rx="1" className="rd-glass" />
          <circle cx="83" cy="104" r="2.4" className="rd-light" />
          <circle cx="2" cy="106" r="2" className="rd-tail" />
          <g className="rd-wheel" style={{ transformOrigin: "16px 112px" }}><circle cx="16" cy="112" r="7" /><line x1="16" y1="106" x2="16" y2="118" /></g>
          <g className="rd-wheel" style={{ transformOrigin: "66px 112px" }}><circle cx="66" cy="112" r="7" /><line x1="66" y1="106" x2="66" y2="118" /></g>
          <path d="M8,86 h38" className="rd-stripe" />
        </g>
      </svg>
      <div className="cost-deco-text"><strong>Контур</strong><span>парк на линии</span></div>
    </div>
  );
}

/** Мусоровозы за месяц: тонны, стоимость вывезенных тонн, общий ФОТ (водители и грузчики) и ФР, по машинам. Вместо «Сейчас в рейсе». */
function GarbageCard({ g }: { g: NonNullable<Dash["garbage"]> }) {
  const max = Math.max(...g.trucks.map((t) => t.tons), 1);
  return (
    <Card title="Мусоровозы" icon={Recycle} actions={<span className="muted small">за {g.month} · <Link to="/garbage-salary">подробнее</Link></span>}>
      {g.trips === 0 ? <Empty icon={Recycle} title="В этом месяце талонов пока нет">Их присылают водители или загружают из Excel в «Журнале тоннажа».</Empty> : (
        <div className="stack-sm">
          <div className="garbage-nums">
            <div><span className="muted small">Вывезено</span><strong>{fmtNum(g.tons, 2)}&nbsp;т</strong><span className="muted small">{g.trips} {plural(g.trips, "рейс", "рейса", "рейсов")} · сегодня {fmtNum(g.today_tons, 2)} т</span></div>
            <div><span className="muted small">Стоимость тонн</span><strong>{rub(g.cost)}</strong></div>
            {g.fot !== null && <div title="Водители и грузчики экипажей за тонны, как в «Зарплате мусоровозов»"><span className="muted small">Общий ФОТ</span><strong>{rub(g.fot)}</strong></div>}
            {g.fr !== null && <div><span className="muted small">ФР</span><strong className={g.fr < 0 ? "bad" : "good"}>{rub(g.fr)}</strong></div>}
          </div>
          <ul className="garbage-trucks">
            {g.trucks.map((t) => (
              <li key={t.plate}>
                <span className="mono">{t.plate}</span>
                <span className="garbage-bar" aria-hidden><span style={{ width: `${Math.round((t.tons / max) * 100)}%` }} /></span>
                <span className="mono right">{fmtNum(t.tons, 1)} т · {t.trips}</span>
              </li>
            ))}
          </ul>
          {g.pending > 0 && <Alert tone="warning">Талонов без веса: {g.pending}. <Link to="/weigh-tickets?state=none">Внести вес</Link></Alert>}
        </div>
      )}
    </Card>
  );
}

const STATUS_COLOR: Record<string, string> = {
  in_work: "var(--success)", in_repair: "var(--error)",
};

const rub = (v: number) => `${new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 0 }).format(Math.round(v))}\u00a0₽`;
const money = (v: number) => (v >= 1_000_000 ? `${fmtNum(v / 1_000_000, 1)}\u00a0млн\u00a0₽` : rub(v));

/** Ёлка стоит с 15 ноября по 15 января. */
const isNewYearSeason = (iso: string) => { const m = Number(iso.slice(5, 7)), day = Number(iso.slice(8, 10)); return (m === 11 && day >= 15) || m === 12 || (m === 1 && day <= 15); };

function greeting(hour: number): string {
  return hour < 5 ? "Доброй ночи" : hour < 12 ? "Доброе утро" : hour < 18 ? "Добрый день" : "Добрый вечер";
}

function Stat({ to, icon: Icon, tone, value, label, bar, foot }: { to?: string; icon: LucideIcon; tone: "mint" | "success" | "error" | "warning" | "info"; value: string; label: string; bar?: number | null; foot?: ReactNode }) {
  const body = (
    <>
      <span className={`stat-icon ${tone}`}><Icon size={26} aria-hidden /></span>
      <span className="stat-body">
        <span className="stat-value">{value}</span>
        <span className="stat-label">{label}</span>
        {bar !== undefined && bar !== null && (
          <span className="stat-bar" aria-hidden><span className={`fill ${tone}`} style={{ width: `${Math.max(2, Math.min(100, bar))}%` }} /></span>
        )}
        {foot && <span className="stat-foot">{foot}</span>}
      </span>
    </>
  );
  return to ? <Link to={to} className="card stat">{body}</Link> : <div className="card stat">{body}</div>;
}

function Donut({ parts, total, centre, sub }: { parts: { code: string; label: string; count: number }[]; total: number; centre: string; sub: string }) {
  const R = 52, C = 2 * Math.PI * R;
  let acc = 0;
  return (
    <svg viewBox="0 0 140 140" className="donut" role="img" aria-label={`${centre} ${sub}`}>
      <circle cx="70" cy="70" r={R} fill="none" stroke="var(--field)" strokeWidth="16" />
      {parts.filter((s) => s.count > 0).map((s) => {
        const len = (s.count / total) * C;
        const el = <circle key={s.code} cx="70" cy="70" r={R} fill="none" stroke={STATUS_COLOR[s.code] ?? "#4a626a"} strokeWidth="16" strokeDasharray={`${Math.max(0, len - 2)} ${C}`} strokeDashoffset={-acc} transform="rotate(-90 70 70)"><title>{`${s.label}: ${s.count}`}</title></circle>;
        acc += len;
        return el;
      })}
      <text x="70" y="68" textAnchor="middle" className="donut-num">{centre}</text>
      <text x="70" y="88" textAnchor="middle" className="donut-sub">{sub}</text>
    </svg>
  );
}

/** Кольцо «Готовность парка»: доля техники на линии. Дуга с градиентом рисуется при появлении карточки. */
function FleetRing({ pct, inWork, total, repair }: { pct: number; inWork: number; total: number; repair: number }) {
  const R = 42, C = 2 * Math.PI * R;
  return (
    <Link to="/vehicles?status=in_work" className="card deco deco-ring">
      <svg viewBox="0 0 120 120" className="ring" role="img" aria-label={`На линии ${inWork} из ${total} машин, ${pct}%`} style={{ "--c": C } as CSSProperties}>
        <defs>
          <linearGradient id="ring-grad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="var(--mint)" /><stop offset="1" stopColor="var(--success)" /></linearGradient>
        </defs>
        <circle cx="60" cy="60" r={R} className="ring-track" />
        <circle cx="60" cy="60" r={R} className="ring-fill" stroke="url(#ring-grad)" strokeDasharray={C} strokeDashoffset={C * (1 - Math.min(100, pct) / 100)} transform="rotate(-90 60 60)" />
        <text x="60" y="60" textAnchor="middle" className="ring-num">{pct}%</text>
        <text x="60" y="78" textAnchor="middle" className="ring-sub">на линии</text>
      </svg>
      <span className="deco-body">
        <span className="deco-title">Готовность парка</span>
        <span className="deco-big">{inWork}<small> из {total}</small></span>
        <span className="deco-sub">{repair ? `в ремонте: ${repair}` : "все исправны"}</span>
      </span>
    </Link>
  );
}

const WEEKDAYS = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];

/** Неделя одной полосой: сегодняшний день подсвечен, выходные приглушены. Номер недели считается по ISO. */
function WeekStrip({ today, to }: { today: string; to?: string }) {
  const [y, m, dd] = today.split("-").map(Number);
  const base = Date.UTC(y, m - 1, dd);
  const dow = (new Date(base).getUTCDay() + 6) % 7;
  const days = WEEKDAYS.map((label, i) => ({ label, date: new Date(base + (i - dow) * 86_400_000), today: i === dow }));
  const thu = days[3].date;
  const jan1 = Date.UTC(thu.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((thu.getTime() - jan1) / 86_400_000 + 1) / 7);
  const monthName = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long" }).format(thu);
  const month = monthName[0].toUpperCase() + monthName.slice(1);
  const body = (
    <>
      <span className="deco-title">Неделя · {month}</span>
      <span className="week" role="list">
        {days.map((x) => (
          <span key={x.label} role="listitem" className={`week-day${x.today ? " today" : ""}${x.label === "Сб" || x.label === "Вс" ? " off" : ""}`} aria-current={x.today ? "date" : undefined}>
            <span className="week-name">{x.label}</span>
            <span className="week-num">{x.date.getUTCDate()}</span>
          </span>
        ))}
      </span>
      <span className="deco-sub">{week}-я неделя года</span>
    </>
  );
  return to ? <Link to={to} className="card deco deco-week">{body}</Link> : <div className="card deco deco-week">{body}</div>;
}

function Kpi({ to, label, value, hint, icon: Icon, tone }: { to: string; label: string; value: number; hint?: string; icon: typeof Truck; tone?: Tone }) {
  return (
    <Link to={to} className={`card kpi ${tone === "warning" ? "warn" : tone === "error" ? "bad" : ""}`}>
      <span className="label"><Icon size={16} aria-hidden /> {label}</span>
      <span className="value">{value}</span>
      {hint && <span className="hint">{hint}</span>}
    </Link>
  );
}

export function Dashboard() {
  const { can, me } = useAuth();
  const entity = useEntityParam();
  const q = useQuery({ queryKey: ["dashboard", entity], queryFn: () => get<Dash>("/dashboard", { legal_entity_id: entity }) });
  const d = q.data;
  const rem = useQuery({ queryKey: ["reminders-summary", entity], queryFn: () => get<{ due: number; soon: number; total: number }>("/reminders/summary", { legal_entity_id: entity }), enabled: can("reminders.view") });
  const tz = me?.org_timezone || "Asia/Novosibirsk";
  const now = new Date();
  const hour = Number(new Intl.DateTimeFormat("ru-RU", { timeZone: tz, hour: "numeric", hourCycle: "h23" }).format(now));
  const longDate = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, day: "numeric", month: "long", year: "numeric" }).format(now);
  const weekday = new Intl.DateTimeFormat("ru-RU", { timeZone: tz, weekday: "long" }).format(now);
  const words = (me?.employee_name || me?.display_name || "").split(" ").filter(Boolean);
  // в карточке сотрудника «Фамилия Имя Отчество»: имя — второе слово; если слово одно (например, логин), берём его
  const name = words.length >= 2 ? words[1] : words[0] ?? "";
  const inWork = d?.vehicles?.by_status.find((s) => s.code === "in_work")?.count ?? 0;
  const total = d?.vehicles?.total ?? 0;
  const pct = (n: number) => (total ? Math.round((n / total) * 100) : 0);
  const exp = d?.expenses;
  const monthName = d ? new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", month: "long" }).format(new Date(`${d.date}T12:00:00Z`)) : "";
  const hasData = !!d && !!(d.vehicles || d.requests || d.waybills || d.jobs || d.fines || d.garbage || rem.data);
  const tasksTotal = d?.reminders?.total ?? (rem.data ? rem.data.due + rem.data.soon : null);
  // быстрые действия: каждый выбирает, какие ему нужны (кнопка «Настроить»); из каталога видно только то, на что есть права
  const quickAll = QUICK.filter((a) => a.ok(can));
  const quickPick = useQuery({ queryKey: ["quick-actions"], queryFn: () => get<{ items: string[] | null }>("/chats/me/quick-actions"), staleTime: 5 * 60_000 });
  const [tuneQuick, setTuneQuick] = useState(false);
  const chosen = quickPick.data?.items;
  const actions = chosen ? chosen.map((id) => quickAll.find((a) => a.id === id)).filter(Boolean) as QuickAction[] : quickAll.filter((a) => a.byDefault);

  return (
    <>
      <div className="dash-head">
        <div>
          <h1>{greeting(hour)}{name ? `, ${name}` : ""}!</h1>
          <div className="muted">Панель управления автопарком компании</div>
        </div>
        <div className="dash-date" aria-label="Сегодня">
          <CalendarClock size={20} aria-hidden />
          <span><strong>{longDate}</strong><br /><span className="muted">{weekday[0].toUpperCase() + weekday.slice(1)}</span></span>
        </div>
      </div>
      <QueryState q={q}>
        {d && (
          <div className="stack">
            {d.waybills && d.waybills.forgotten > 0 && (
              <Alert tone="warning">Путевых листов, открытых дольше суток: {d.waybills.forgotten}. Возможно, их забыли закрыть. <Link to="/waybills?status=open">Открыть список</Link></Alert>
            )}
            {d.jobs && d.jobs.stale > 0 && (
              <Alert tone="warning">Заданий, не закрытых за прошлые дни: {d.jobs.stale}. Их нужно закрыть или отменить. <Link to={d.jobs.own ? "/jobs/mine" : "/jobs"}>Открыть задания</Link></Alert>
            )}

            <div className="stat-row">
              {d.vehicles && <Stat to="/vehicles" icon={Truck} tone="mint" value={String(total)} label="Всего техники" />}
              {d.vehicles && total > 0 && <Stat to="/vehicles?status=in_work" icon={CheckCircle2} tone="success" value={String(inWork)} label="На линии" bar={pct(inWork)} foot={`${pct(inWork)}%`} />}
              {d.vehicles && total > 0 && <Stat to="/vehicles?status=in_repair" icon={Wrench} tone="error" value={String(d.vehicles.attention)} label="В ремонте" bar={pct(d.vehicles.attention)} foot={`${pct(d.vehicles.attention)}%`} />}
              {d.osago && (
                <Stat to="/dossier/vehicles" icon={ShieldCheck} tone={d.osago.expired ? "error" : d.osago.soon ? "warning" : "success"} value={String(d.osago.soon)} label="ОСАГО"
                  foot={d.osago.total === 0 ? "полисы не внесены" : d.osago.items[0]
                    ? <span className={d.osago.expired ? "bad" : undefined}>{d.osago.items[0].plate} · {d.osago.items[0].left_text}</span>
                    : "все полисы действуют"} />
              )}
              {exp && (
                <Stat to="/expenses" icon={Wallet} tone="info" value={exp.month_total >= 1_000_000 ? `${fmtNum(exp.month_total / 1_000_000, 1)}\u00a0млн\u00a0₽` : rub(exp.month_total)} label="Расходы за месяц без топлива"
                  foot={exp.delta_pct === null ? "в прошлом месяце не было" : (
                    <Delta pct={exp.delta_pct} />
                  )} />
              )}
              {tasksTotal !== null && <Stat to="/reminders" icon={ClipboardCheck} tone="mint" value={String(tasksTotal)} label={plural(tasksTotal, "Открытая задача", "Открытые задачи", "Открытых задач")} />}
            </div>

            <div className="grid cols-4">
              {d.jobs && <Kpi to={d.jobs.own ? "/jobs/mine" : "/jobs"} icon={CalendarCheck} label="Задания на сегодня" value={d.jobs.today}
                hint={d.jobs.today ? `Не закончено: ${d.jobs.open} · выполнено: ${d.jobs.done}` : "На сегодня заданий нет"} tone={d.jobs.stale ? "warning" : undefined} />}
              {d.requests && <Kpi to="/requests?status=open" icon={Wrench} label="Открытые обращения" value={d.requests.open}
                hint={[d.requests.urgent && `срочных: ${d.requests.urgent}`, d.requests.overdue && `просрочено: ${d.requests.overdue}`, d.requests.awaiting_approval && `ждут согласования: ${d.requests.awaiting_approval}`].filter(Boolean).join(" · ") || "Срочных нет"}
                tone={d.requests.overdue ? "error" : d.requests.urgent ? "warning" : undefined} />}
              {d.vehicles && total > 0 && <FleetRing pct={pct(inWork)} inWork={inWork} total={total} repair={d.vehicles.attention} />}
              {hasData && <WeekStrip today={d.date} to={can("calendar.view") ? "/calendar" : undefined} />}
              {rem.data && !d.reminders && <Kpi to="/reminders" icon={BellRing} label="Напоминания" value={rem.data.due + rem.data.soon}
                hint={rem.data.total ? `Наступило: ${rem.data.due} · скоро: ${rem.data.soon}` : "Ничего не истекает"} tone={rem.data.due ? "error" : rem.data.soon ? "warning" : undefined} />}
            </div>
            {!hasData && (
              <Empty icon={AlertTriangle} title="Для вашей роли здесь пока нечего показывать">Перейдите в нужный раздел через меню слева.</Empty>
            )}

            {(d.costs || d.garbage) && (
              <div className={d.costs && d.garbage ? "dash-2-1" : "grid"}>
                {d.costs && (() => {
                  const cols = d.garbage ? 3 : 4;
                  const rest = d.costs.length % cols;
                  return (
                    <section className="cost-block" aria-label={`Расходы за ${monthName}`}>
                      <div className="cost-head"><h2><Wallet size={17} aria-hidden /> Расходы за {monthName}</h2>{exp && <Link to="/expenses" className="small">Все расходы</Link>}</div>
                      <div className={`cost-grid cols-${cols}`}>
                        {d.costs.map((c) => {
                          const look = COST_LOOK[c.code] ?? { icon: Wallet, tone: "info" as const };
                          return <Stat key={c.code} to={c.to} icon={look.icon} tone={look.tone} value={money(c.month_total)} label={c.label} foot={<Delta pct={c.delta_pct} />} />;
                        })}
                        <RoadDeco span={rest ? cols - rest : cols} />
                      </div>
                    </section>
                  );
                })()}
                {d.garbage && <GarbageCard g={d.garbage} />}
              </div>
            )}

            <div className="dash-4">
              {d.vehicles && (
                <Card title="Состояние парка" icon={PieChart}>
                  {total === 0 ? <Empty icon={Truck} title="Техники пока нет">{can("vehicles.create") ? "Добавьте первую машину кнопкой «Добавить технику»." : "Попросите добавить технику."}</Empty> : (
                    <div className="fleet">
                      <Donut parts={d.vehicles.by_status} total={total} centre={`${pct(inWork)}%`} sub="в работе" />
                      <ul className="fleet-list">
                        {d.vehicles.by_status.filter((s) => s.count > 0).map((s) => (
                          <li key={s.code}>
                            <Link to={`/vehicles?status=${s.code}`}><span className="dot" style={{ background: STATUS_COLOR[s.code] ?? "#4a626a" }} aria-hidden />{s.label}<span className="mono right">{s.count}</span></Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </Card>
              )}
              {d.maintenance && (
                <Card title="Ближайшее ТО" icon={Wrench} actions={<Link to="/reminders">Все</Link>}>
                  {d.maintenance.items.length === 0 ? <Empty icon={CalendarCheck} title="Плановых ТО нет">Срок ТО задаётся в карточке машины, на вкладке «ТО».</Empty> : (
                    <div className="stack-sm">
                      {d.maintenance.items.map((m) => (
                        <Link key={m.id} to={`/vehicles/${m.vehicle_id}?tab=maintenance`} className="to-item" style={{ color: "inherit", textDecoration: "none" }}>
                          <span className="to-name"><strong>{m.plate}</strong> <span className="muted">{m.name}</span></span>
                          <span className="muted small">{m.kind_label}{m.work ? `: ${m.work}` : ""}</span>
                          <span className={`badge ${m.level === "due" ? "error" : m.level === "soon" ? "warning" : "neutral"}`}>{m.level === "due" ? "Пора · " : m.level === "soon" ? "Скоро · " : ""}{m.left_text}</span>
                        </Link>
                      ))}
                    </div>
                  )}
                </Card>
              )}
              {d.fines && (
                <Card title="Штрафы" icon={Gavel} actions={<Link to="/fines?state=unpaid">Все штрафы</Link>}>
                  {d.fines.unpaid === 0 ? <Empty icon={CheckCircle2} title="Неоплаченных штрафов нет">Новые штрафы вносятся в разделе «Штрафы».</Empty> : (
                    <div className="fines">
                      <div className="orders-sum">{money(d.fines.unpaid_total)}</div>
                      <div className="muted small">не оплачено: {d.fines.unpaid} {plural(d.fines.unpaid, "штраф", "штрафа", "штрафов")}</div>
                      {(d.fines.overdue > 0 || d.fines.soon > 0) && (
                        <div className="fines-badges">
                          {d.fines.overdue > 0 && <span className="badge error">Просрочено: {d.fines.overdue}</span>}
                          {d.fines.soon > 0 && <span className="badge warning">Срок в ближайшие {d.fines.days} дн.: {d.fines.soon}</span>}
                        </div>
                      )}
                      <div className="stack-sm">
                        {d.fines.items.map((f) => (
                          <Link key={f.id} to={`/fines?state=unpaid&q=${encodeURIComponent(f.plate)}`} className="to-item" style={{ color: "inherit", textDecoration: "none" }}>
                            <span className="to-name"><strong>{f.plate}</strong> <span className="muted">{rub(f.amount)}{f.discount ? " · скидка" : ""}{f.payer === "driver" ? " · с водителя" : ""}</span></span>
                            {f.resolution_number && <span className="muted small trunc" title={`Постановление ${f.resolution_number}`}>№ {f.resolution_number}</span>}
                            <span className={`badge ${f.level === "due" ? "error" : f.level === "soon" ? "warning" : "neutral"}`}>{f.level === "soon" ? "Скоро · " : ""}{f.left_text}</span>
                          </Link>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>
              )}
              {d.orders && (
                <Card title="Заказы" icon={PackageSearch} actions={<Link to="/orders">Все заказы</Link>}>
                  <div className="orders">
                    <div className="orders-sum">{money(d.orders.month_total)}</div>
                    <div className="muted small">за {monthName}, с НДС</div>
                    <div className="orders-meta">
                      <span>Заказов за месяц: <strong>{d.orders.month_count}</strong></span>
                      <span>В работе: <strong>{d.orders.active}</strong></span>
                    </div>
                    <div className="muted small">
                      {d.orders.delta_pct === null
                        ? "в прошлом месяце заказов не было"
                        : <span className={d.orders.delta_pct > 0 ? "good" : d.orders.delta_pct < 0 ? "bad" : undefined}>{d.orders.delta_pct > 0 ? <ArrowUp size={13} aria-hidden /> : d.orders.delta_pct < 0 ? <ArrowDown size={13} aria-hidden /> : null} {d.orders.delta_pct > 0 ? "+" : ""}{d.orders.delta_pct}% к прошлому месяцу ({money(d.orders.prev_total)})</span>}
                    </div>
                  </div>
                </Card>
              )}
              {quickAll.length > 0 && (
                <Card title="Быстрые действия" icon={Plus} className="quick-card"
                  actions={<button type="button" className="link-btn" onClick={() => setTuneQuick(true)}><Settings2 size={14} aria-hidden /> Настроить</button>}>
                  {actions.length === 0 ? <p className="muted small" style={{ margin: 0 }}>Здесь пусто. Нажмите «Настроить» и выберите нужные кнопки.</p> : (
                    <div className="quick">
                      {actions.map((a) => <Link key={a.id} to={a.to} className="quick-btn"><a.icon size={22} aria-hidden /><span>{a.label}</span></Link>)}
                    </div>
                  )}
                </Card>
              )}
              {isNewYearSeason(d.date) && <NewYearTile today={d.date} />}
            </div>

            <div className="dash-3">
              {d.reminders && (
                <Card title="Мои задачи" icon={ClipboardCheck} actions={<Link to="/reminders">Все задачи</Link>}>
                  {d.reminders.items.length === 0 ? <Empty icon={CheckCircle2} title="Срочного нет">Сроки, штрафы и ТО, которые подходят, появятся здесь.</Empty> : (
                    <div className="stack-sm">
                      {d.reminders.items.map((r, i) => (
                        <Link key={i} to={r.url} className="task" style={{ color: "inherit", textDecoration: "none" }}>
                          <span className="task-main"><span>{r.title}</span>{r.subject && <span className="muted small"> · {r.subject}</span>}</span>
                          <span className={`badge ${r.level === "due" ? "error" : "warning"}`}>{r.left_text}</span>
                        </Link>
                      ))}
                    </div>
                  )}
                </Card>
              )}
              {d.requests && (
                <Card title="Последние обращения" icon={Wrench} actions={<Link to="/requests?status=open">Все открытые</Link>}>
                  {d.requests.latest.length === 0 ? <Empty icon={Wrench} title="Открытых обращений нет" /> : (
                    <div className="stack-sm">
                      {d.requests.latest.map((r) => (
                        <Link key={r.id} to={`/requests/${r.id}`} className="row" style={{ color: "inherit", textDecoration: "none" }}>
                          <span className="muted mono">№{r.number}</span>
                          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.title} <span className="muted">· {r.plate}</span></span>
                          <Priority code={r.priority} label={r.priority_label} />
                          <RequestStatus code={r.status} label={r.status_label} />
                        </Link>
                      ))}
                    </div>
                  )}
                </Card>
              )}
              {d.audit && (
                <Card title="Последняя активность" icon={History} actions={<Link to="/audit">Весь журнал</Link>}>
                  <div className="stack-sm">
                    {d.audit.latest.map((a) => (
                      <div key={a.id} className="row"><span className="muted small nowrap">{fmtDateTime(a.at)}</span><span>{a.action_label}</span><span className="spacer" /><span className="muted small">{a.user_login}</span></div>
                    ))}
                  </div>
                </Card>
              )}
            </div>
            {me && !me.employee_id && me.roles.some((r) => r.code === "driver") && (
              <Alert tone="warning">К вашему входу не привязана карточка сотрудника, поэтому закреплённая техника и путевые листы не видны. Попросите администратора привязать карточку.</Alert>
            )}
          </div>
        )}
      </QueryState>
      {tuneQuick && <QuickTune all={quickAll} chosen={actions.map((a) => a.id)} onClose={() => setTuneQuick(false)} />}
    </>
  );
}

type Can = (perm: string) => boolean;
interface QuickAction { id: string; to: string; icon: LucideIcon; label: string; ok: (can: Can) => boolean; byDefault?: boolean }
/** Каталог быстрых действий. Видны только те, на что у человека есть права; byDefault — что стоит, пока человек ничего не выбрал. */
const QUICK: QuickAction[] = [
  { id: "vehicle", to: "/vehicles?new=1", icon: Truck, label: "Добавить технику", ok: (c) => c("vehicles.create"), byDefault: true },
  { id: "request", to: "/requests?new=1", icon: Wrench, label: "Обращение на ремонт", ok: (c) => c("requests.create"), byDefault: true },
  { id: "waybill", to: "/waybills?new=1", icon: ClipboardList, label: "Путевой лист", ok: (c) => c("waybills.create") || c("waybills.create_own"), byDefault: true },
  { id: "orders", to: "/orders", icon: PackageSearch, label: "Заказы", ok: (c) => c("orders.view"), byDefault: true },
  { id: "chats", to: "/chats", icon: MessagesSquare, label: "Чаты", ok: () => true },
  { id: "bill", to: "/bills/new", icon: ReceiptText, label: "Внести счёт", ok: (c) => c("bills.create") },
  { id: "fuel", to: "/fuel-fills?new=1", icon: FuelIcon, label: "Заправка", ok: (c) => c("fuel_fills.create") },
  { id: "trip", to: "/trips?new=1", icon: NotebookPen, label: "Рейс", ok: (c) => c("trips.create") },
  { id: "hours", to: "/worklog?new=1", icon: Timer, label: "Внести часы", ok: (c) => c("worklog.create") },
  { id: "tonnage", to: "/weigh-tickets", icon: Weight, label: "Тоннаж", ok: (c) => c("weigh_tickets.view") },
  { id: "garbage-salary", to: "/garbage-salary", icon: WalletIcon, label: "Зарплата мусоровозов", ok: (c) => c("worklog.view") },
  { id: "timesheet", to: "/timesheet", icon: Table2, label: "Табель", ok: (c) => c("timesheet.view") },
  { id: "route-board", to: "/route-board", icon: CalendarRange, label: "Маршруты по дням", ok: (c) => c("route_plan.view") },
  { id: "routes", to: "/garbage-routes", icon: Signpost, label: "Маршруты", ok: (c) => c("garbage_routes.view") },
  { id: "reports", to: "/reports", icon: BarChart3, label: "Отчёты", ok: (c) => c("reports.view") },
  { id: "expenses", to: "/expenses", icon: WalletIcon, label: "Расходы", ok: (c) => c("reports.money") },
  { id: "employee", to: "/employees?new=1", icon: UserPlus, label: "Новый сотрудник", ok: (c) => c("employees.create") },
  { id: "calendar", to: "/calendar", icon: CalendarClock, label: "Календарь", ok: (c) => c("calendar.view") },
  { id: "reminders", to: "/reminders", icon: BellRing, label: "Напоминания", ok: (c) => c("reminders.view") },
];

/** Окно «Быстрые действия»: отметьте нужные кнопки, порядок — как отмечали. */
function QuickTune({ all, chosen, onClose }: { all: QuickAction[]; chosen: string[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [sel, setSel] = useState<string[]>(chosen);
  const [busy, setBusy] = useState(false);
  const toggle = (id: string) => setSel((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const save = async (items: string[] | null) => {
    setBusy(true);
    try { await put("/chats/me/quick-actions", { items: items ?? all.filter((a) => a.byDefault).map((a) => a.id) }); qc.invalidateQueries({ queryKey: ["quick-actions"] }); onClose(); }
    finally { setBusy(false); }
  };
  return (
    <Modal title="Быстрые действия" onClose={onClose}
      footer={<><Button variant="ghost" onClick={() => save(null)}>Как было</Button><Button onClick={onClose}>Отмена</Button><Button variant="primary" loading={busy} onClick={() => save(sel)}>Сохранить ({sel.length})</Button></>}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>Отметьте кнопки, которые нужны вам на главной. Порядок — в каком отмечаете. Настройка только ваша, у других остаётся своя.</p>
        <div className="quick-tune">
          {all.map((a) => {
            const i = sel.indexOf(a.id);
            return (
              <button type="button" key={a.id} className={`quick-tune-item ${i >= 0 ? "on" : ""}`} onClick={() => toggle(a.id)} aria-pressed={i >= 0}>
                <a.icon size={18} aria-hidden /><span>{a.label}</span>{i >= 0 && <span className="quick-tune-n">{i + 1}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </Modal>
  );
}
