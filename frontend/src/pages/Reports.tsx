// Отчёты: список доступных и сам отчёт (период, диаграмма, таблица с итогами, дополнительные таблицы, выгрузка в Excel и CSV).
// Что показывать, решает сервер: столбцы без права доступа сюда не приходят, а в «hidden» сказано, чего не хватает.
import { useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { BarChart3, ChevronLeft, ChevronRight, FileSpreadsheet, FileText } from "lucide-react";
import { get, post, qs, errorText, ApiError, apiUrl } from "../api";
import { fmtDate, fmtDateTime, fmtMoney, fmtNum, todayIso } from "../format";
import { useEntityParam, useUrlState } from "../hooks";
import { Alert, Button, Card, Empty, Field, Modal, PageHeader, QueryState, useToast } from "../ui";

interface ReportItem { name: string; title: string; period: "month" | "range" | "year12" | "day" | "months"; money: boolean; desc: string }
interface Cell { key: string; label: string; kind: string }
type Value = string | number | null;
interface Tbl { columns: Cell[]; rows: Value[][]; totals: Value[] | null }
interface Extra extends Tbl { title: string }
interface ChartData { labels: string[]; values: number[]; unit: string; titles: string[] }
interface ReportData {
  name: string; title: string; note: string; money: boolean; hidden: string[]; legal_entity_id: number | null;
  period: { kind: "month" | "range" | "year12" | "day" | "months"; from: string; to: string; month: string; n?: number | null };
  table: Tbl; chart: ChartData | null; extras: Extra[]; can: { export: boolean };
  day_rows?: { employee_id: number | null; can_edit: boolean; kind: string }[];
  matrix?: Matrix | null; table_title?: string;
}
interface MatrixRow { label: string; kind: "ton" | "money" | "text"; values: (number | string | null)[]; total: number | null; strong: boolean }
interface Matrix { days: string[]; blocks: { title: string; rows: MatrixRow[] }[]; footer: MatrixRow | null; money: boolean }

/* ---------------- даты ---------------- */

const pad = (n: number) => String(n).padStart(2, "0");
const isoOf = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function shiftMonth(month: string, delta: number): string {
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7)) - 1 + delta;
  return `${y + Math.floor(m / 12)}-${pad(((m % 12) + 12) % 12 + 1)}`;
}

function presets(today: string): { label: string; from: string; to: string }[] {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const prev = shiftMonth(today.slice(0, 7), -1), py = Number(prev.slice(0, 4)), pm = Number(prev.slice(5, 7));
  const d30 = new Date(Date.UTC(y, m - 1, Number(today.slice(8, 10))) - 29 * 86400000);
  return [
    { label: "Этот месяц", from: isoOf(y, m, 1), to: today },
    { label: "Прошлый месяц", from: isoOf(py, pm, 1), to: isoOf(py, pm, lastDay(py, pm)) },
    { label: "Последние 30 дней", from: isoOf(d30.getUTCFullYear(), d30.getUTCMonth() + 1, d30.getUTCDate()), to: today },
    { label: "С начала года", from: isoOf(y, 1, 1), to: today },
    { label: "Прошлый год", from: isoOf(y - 1, 1, 1), to: isoOf(y - 1, 12, 31) },
  ];
}

/* ---------------- значения ---------------- */

function show(kind: string, key: string, v: Value, total = false): string {
  // в итоговой строке первой колонкой может стоять подпись «Итого», даже если колонка датная
  if (total && typeof v === "string") return v;
  if (v === null || v === undefined || v === "") {
    if (kind === "datetime") return key === "from" ? "до начала учёта" : key === "to" ? "идёт сейчас" : "—";
    return "—";
  }
  if (typeof v === "string") return kind === "date" ? fmtDate(v) : kind === "datetime" ? fmtDateTime(v) : v;
  if (kind === "money") return v === 0 && !total ? "—" : fmtMoney(v);
  if (kind === "dec") return v === 0 && !total ? "—" : fmtNum(v, 1);
  if (kind === "ton") return v === 0 && !total ? "—" : fmtNum(v, 2);
  if (kind === "int") return fmtNum(v, 0);
  return String(v);
}

const isNumeric = (kind: string) => kind === "money" || kind === "dec" || kind === "int" || kind === "ton";

/* ---------------- диаграмма ---------------- */

function niceMax(peak: number): number {
  if (peak <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(peak)));
  for (const k of [1, 2, 2.5, 5, 10]) if (k * exp >= peak) return k * exp;
  return 10 * exp;
}

function BarChart({ chart }: { chart: ChartData }) {
  const W = 760, H = 262, L = 56, R = 12, T = 28, B = 66;
  const max = niceMax(Math.max(...chart.values, 0));
  const n = chart.values.length, step = (W - L - R) / n, bw = Math.min(40, step * 0.62);
  const y = (v: number) => T + (H - T - B) * (1 - v / max);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((k) => k * max);
  const labelled = n <= 14;
  const tons = chart.unit === "т";                       // тонны с десятыми: 0,8 т не должно стать «1»
  const tickDec = tons && max < 8 ? 1 : 0, valDec = tons ? 1 : 0;
  return (
    <svg className="report-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Диаграмма, ${chart.unit}`}>
      {ticks.map((t) => (
        <g key={t}>
          <line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeWidth={1} />
          <text x={L - 8} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--text-2)">{fmtNum(t, tickDec)}</text>
        </g>
      ))}
      <text x={L} y={12} textAnchor="start" fontSize={11} fill="var(--text-2)">{chart.unit}</text>
      {chart.values.map((v, i) => {
        const x = L + step * i + (step - bw) / 2, top = y(v);
        return (
          <g key={i}>
            <rect x={x} y={top} width={bw} height={Math.max(H - B - top, v > 0 ? 1 : 0)} rx={3} fill="var(--mint)" opacity={0.9}>
              <title>{`${chart.titles[i] ?? chart.labels[i]}: ${fmtNum(v, 1)} ${chart.unit}`}</title>
            </rect>
            {labelled && v > 0 && <text x={x + bw / 2} y={top - 4} textAnchor="middle" fontSize={10} fill="var(--text)">{fmtNum(v, valDec)}</text>}
            <text x={x + bw / 2} y={H - B + 14} fontSize={11} fill="var(--text-2)" textAnchor="end" transform={`rotate(-35 ${x + bw / 2} ${H - B + 14})`}>{chart.labels[i]}</text>
          </g>
        );
      })}
    </svg>
  );
}

/* ---------------- таблица ---------------- */

function DataTable({ t, empty, cell }: { t: Tbl; empty: string; cell?: (c: Cell, row: number) => ReactNode | null }) {
  if (t.rows.length === 0) return <Empty icon={BarChart3} title="Нет данных">{empty}</Empty>;
  return (
    <div className="table-wrap">
      <table className="table report-table">
        <thead>
          <tr>{t.columns.map((c) => <th key={c.key} className={isNumeric(c.kind) ? "num" : ""}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {t.rows.map((r, i) => (
            <tr key={i}>
              {t.columns.map((c, j) => <td key={c.key} className={isNumeric(c.kind) ? "num" : ""}>{cell?.(c, i) ?? show(c.kind, c.key, r[j])}</td>)}
            </tr>
          ))}
        </tbody>
        {t.totals && (
          <tfoot>
            <tr>
              {t.columns.map((c, j) => {
                const v = t.totals![j];
                return <td key={c.key} className={isNumeric(c.kind) ? "num" : ""}><strong>{v === null || v === undefined ? "" : show(c.kind, c.key, v, true)}</strong></td>;
              })}
            </tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

/* ---------------- листы по машинам (как таблица «ЗП» в Excel) ---------------- */

function mcell(r: MatrixRow, v: number | string | null): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "string") return v;
  return r.kind === "money" ? fmtMoney(v) : r.kind === "ton" ? fmtNum(v, 2) : String(v);
}

function MatrixRows({ rows, days }: { rows: MatrixRow[]; days: string[] }) {
  return (
    <>
      {rows.map((r, i) => (
        <tr key={i} className={r.strong ? "m-strong" : ""}>
          <td>{r.label}</td>
          {days.map((_, j) => <td key={j} className={r.kind === "text" ? "" : "num"}>{mcell(r, r.values[j])}</td>)}
          <td className="num"><strong>{r.total === null ? "" : mcell(r, r.total)}</strong></td>
        </tr>
      ))}
    </>
  );
}

function MatrixView({ m }: { m: Matrix }) {
  const head = (
    <thead><tr><th>Дата</th>{m.days.map((d) => <th key={d} className="num">{d.slice(8, 10)}.{d.slice(5, 7)}</th>)}<th className="num">Итого</th></tr></thead>
  );
  return (
    <>
      {m.blocks.map((b) => (
        <Card key={b.title} title={b.title} flush className="report-wide">
          <div className="table-wrap"><table className="table report-table matrix-table">{head}<tbody><MatrixRows rows={b.rows} days={m.days} /></tbody></table></div>
        </Card>
      ))}
      {m.footer && (
        <Card flush className="report-wide">
          <div className="table-wrap"><table className="table report-table matrix-table">{head}<tbody><MatrixRows rows={[m.footer]} days={m.days} /></tbody></table></div>
        </Card>
      )}
    </>
  );
}

/* ---------------- тип занятости за день: ручной выбор ---------------- */

const KIND_TEXT: Record<string, string> = { work: "Работа", repair: "Ремонт", both: "Работа и ремонт" };

interface KindPreview { changed: number; hours: number; before: number; after: number; no_rate: boolean; need_description: boolean }

function KindDialog({ who, employeeId, date, kind, onClose }: { who: string; employeeId: number; date: string; kind: "work" | "repair"; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [note, setNote] = useState("");
  const body = { employee_id: employeeId, work_date: date, kind };
  const pre = useQuery({ queryKey: ["day-kind-preview", employeeId, date, kind], queryFn: () => post<KindPreview>("/payroll/day-kind", { ...body, dry_run: true }), retry: false, gcTime: 0, staleTime: 0 });
  const m = useMutation({
    mutationFn: () => post<KindPreview>("/payroll/day-kind", { ...body, description: note.trim() }),
    onSuccess: () => { qc.invalidateQueries(); toast.success(`Часы переведены: «${KIND_TEXT[kind]}»`); onClose(); },
  });
  const p = pre.data;
  const needNote = !!p?.need_description;
  const ready = !!p && p.changed > 0 && (!needNote || note.trim().length >= 3);
  return (
    <Modal title={`Тип занятости: ${KIND_TEXT[kind]}`} onClose={onClose} footer={<>
      <Button onClick={onClose}>Отмена</Button>
      <Button variant="primary" loading={m.isPending} disabled={!ready} onClick={() => m.mutate()}>Перевести часы</Button>
    </>}>
      <div className="stack">
        <p>{who}, {fmtDate(date)}. Все часы этого человека за день станут «{KIND_TEXT[kind]}», ставка возьмётся из его тарифа на {kind === "repair" ? "ремонт" : "работу"}.</p>
        {pre.isPending && <p className="muted">Считаю, как изменится сумма…</p>}
        {pre.isError && <Alert tone="error">{errorText(pre.error)}</Alert>}
        {p && p.changed === 0 && <Alert tone="info">Все часы за этот день уже в типе «{KIND_TEXT[kind]}».</Alert>}
        {p && p.changed > 0 && (
          <p>Переносится {fmtNum(p.hours, 1)} ч. Сумма за день: <strong>{fmtMoney(p.before)} ₽ → {fmtMoney(p.after)} ₽</strong>.</p>
        )}
        {p && p.changed > 0 && p.no_rate && <Alert tone="warning">У сотрудника не назначен тариф на {kind === "repair" ? "ремонт" : "работу"}: переведённые часы пока дадут 0 ₽. Сумма появится, когда директор назначит тариф.</Alert>}
        {needNote && (
          <Field label="Что делали на ремонте" hint="Обязательно: хотя бы несколько слов. Впишется в записи без описания.">
            <textarea className="input" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
          </Field>
        )}
        {m.isError && <Alert tone="error">{errorText(m.error)}</Alert>}
      </div>
    </Modal>
  );
}

/* ---------------- список отчётов ---------------- */

const PERIOD_TEXT = { month: "За месяц", range: "За выбранные даты", year12: "12 месяцев", day: "За один день", months: "От 1 до 12 месяцев" };
const shiftDay = (iso: string, n: number) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

export function ReportsIndex() {
  const q = useQuery({ queryKey: ["reports"], queryFn: () => get<{ items: ReportItem[]; can: { export: boolean; money: boolean } }>("/reports") });
  const d = q.data;
  return (
    <>
      <PageHeader title="Отчёты" sub="Пробег, топливо, затраты, простои и заказы. Каждый отчёт можно скачать в Excel. Показывается только то, к чему у вас есть доступ" />
      <QueryState q={q}>
        {d && (d.items.length === 0
          ? <Empty icon={BarChart3} title="Отчётов для вас пока нет">Отчёты строятся по данным из разделов. Обратитесь к руководителю, если нужен доступ.</Empty>
          : (
            <div className="grid cols-3 report-cards">
              {d.items.filter((r) => r.name !== "garbage_salary").map((r) => (
                <Link key={r.name} to={`/reports/${r.name}`} className="card report-card">
                  <div className="row"><BarChart3 size={18} aria-hidden /><h2>{r.title}</h2></div>
                  <p className="muted">{r.desc}</p>
                  <span className="muted small">{PERIOD_TEXT[r.period]}{r.money ? " · с деньгами" : ""}</span>
                </Link>
              ))}
            </div>
          ))}
        {d && !d.can.money && d.items.length > 0 && <p className="muted small" style={{ marginTop: 14 }}>Суммы в рублях в отчётах скрыты: у вас нет права видеть деньги в отчётах.</p>}
      </QueryState>
    </>
  );
}

/* ---------------- отчёт ---------------- */

export function ReportView() {
  const { name = "" } = useParams();
  const entity = useEntityParam();
  const today = todayIso();
  const [s, setS] = useUrlState({ month: "", from: "", to: "", n: "" });
  const q = useQuery({
    queryKey: ["report", name, entity, s.month, s.from, s.to, s.n],
    queryFn: () => get<ReportData>(`/reports/${name}`, { legal_entity_id: entity, month: s.month, from: s.from, to: s.to, n: s.n || undefined }),
    placeholderData: (p) => (p && p.name === name ? p : undefined), retry: false,
  });
  const list = useQuery({ queryKey: ["reports"], queryFn: () => get<{ items: ReportItem[] }>("/reports") });
  const d = q.data;
  const kind = d?.period.kind ?? list.data?.items.find((r) => r.name === name)?.period ?? "month";
  const month = s.month || d?.period.month || today.slice(0, 7);
  const from = s.from || d?.period.from || (kind === "day" ? today : `${today.slice(0, 4)}-01-01`);
  const to = s.to || d?.period.to || today;
  const exportParams = d ? { legal_entity_id: entity, ...(d.period.kind === "range" ? { from: d.period.from, to: d.period.to } : d.period.kind === "day" ? { from: d.period.from } : d.period.kind === "months" ? { month: d.period.month, n: d.period.n ?? undefined } : { month: d.period.month }) } : {};
  const badPeriod = q.error instanceof ApiError && q.error.code === "bad_period";
  const [pend, setPend] = useState<{ row: number; kind: "work" | "repair" } | null>(null);
  const dayCell = (c: Cell, i: number): ReactNode | null => {
    const meta = d?.day_rows?.[i];
    if (c.key !== "kind" || !meta?.can_edit || meta.employee_id === null) return null;
    const who = String(d?.table.rows[i]?.[0] ?? "");
    return (
      <select className="input compact kind-select" aria-label={`Тип занятости: ${who}`} value={meta.kind}
        onChange={(e) => { if (e.target.value === "work" || e.target.value === "repair") setPend({ row: i, kind: e.target.value }); }}>
        {meta.kind === "both" && <option value="both">Работа и ремонт</option>}
        <option value="work">Работа</option>
        <option value="repair">Ремонт</option>
      </select>
    );
  };
  const pendMeta = pend ? d?.day_rows?.[pend.row] : undefined;

  return (
    <>
      <PageHeader crumb={<Link to="/reports">Отчёты</Link>} title={d?.title ?? "Отчёт"} sub={d?.note}
        actions={d?.can.export ? (
          <div className="row wrap">
            <a className="btn" href={apiUrl(`/reports/${name}/export.xlsx${qs(exportParams)}`)}><FileSpreadsheet size={16} aria-hidden /> Скачать в Excel</a>
            <a className="btn" href={apiUrl(`/reports/${name}/export.csv${qs(exportParams)}`)}><FileText size={16} aria-hidden /> CSV</a>
          </div>) : undefined} />
      <div className="stack">
        <div className="toolbar report-period">
          {kind === "day" ? (
            <>
              <Button size="sm" icon={ChevronLeft} aria-label="Предыдущий день" onClick={() => setS({ from: shiftDay(from, -1) })} />
              <label className="row" style={{ gap: 6 }}><span className="muted small">День</span>
                <input className="input compact" type="date" aria-label="День" value={from} max={today} onChange={(e) => e.target.value && setS({ from: e.target.value })} /></label>
              <Button size="sm" icon={ChevronRight} aria-label="Следующий день" disabled={from >= today} onClick={() => setS({ from: shiftDay(from, 1) })} />
              <Button size="sm" onClick={() => setS({ from: today })}>Сегодня</Button>
              <Button size="sm" onClick={() => setS({ from: shiftDay(today, -1) })}>Вчера</Button>
            </>
          ) : kind === "range" ? (
            <>
              <label className="row" style={{ gap: 6 }}><span className="muted small">С</span>
                <input className="input compact" type="date" aria-label="Дата с" value={from} onChange={(e) => setS({ from: e.target.value, to })} /></label>
              <label className="row" style={{ gap: 6 }}><span className="muted small">По</span>
                <input className="input compact" type="date" aria-label="Дата по" value={to} onChange={(e) => setS({ from, to: e.target.value })} /></label>
              <div className="chips" role="group" aria-label="Быстрый выбор периода">
                {presets(today).map((p) => <button key={p.label} className="chip-btn" aria-pressed={from === p.from && to === p.to} onClick={() => setS({ from: p.from, to: p.to })}>{p.label}</button>)}
              </div>
            </>
          ) : (
            <>
              <Button size="sm" icon={ChevronLeft} aria-label="Предыдущий месяц" onClick={() => setS({ month: shiftMonth(month, -1) })} />
              {kind === "months" && (
                <label className="row" style={{ gap: 6 }}><span className="muted small">Сколько месяцев</span>
                  <select className="input compact" aria-label="Сколько месяцев" value={s.n || String(d?.period.n ?? 12)} onChange={(e) => setS({ n: e.target.value })}>
                    {Array.from({ length: 12 }, (_, i) => i + 1).map((k) => <option key={k} value={k}>{k}</option>)}
                  </select></label>
              )}
              <label className="row" style={{ gap: 6 }}><span className="muted small">{kind === "year12" || kind === "months" ? "Последний месяц" : "Месяц"}</span>
                <input className="input compact" type="month" aria-label="Месяц" value={month} onChange={(e) => e.target.value && setS({ month: e.target.value })} /></label>
              <Button size="sm" icon={ChevronRight} aria-label="Следующий месяц" onClick={() => setS({ month: shiftMonth(month, 1) })} />
              <Button size="sm" onClick={() => setS({ month: today.slice(0, 7) })}>Текущий месяц</Button>
            </>
          )}
        </div>
        {badPeriod && <Alert tone="error">{(q.error as ApiError).message}</Alert>}
        {!badPeriod && (
          <QueryState q={q} what="Отчёт">
            {d && (
              <>
                {d.hidden.length > 0 && (
                  <Alert tone="info">
                    <strong>Часть данных не показана.</strong>
                    <ul className="plain-list">{d.hidden.map((h) => <li key={h}>{h}</li>)}</ul>
                  </Alert>
                )}
                {d.chart && <Card title="Диаграмма"><BarChart chart={d.chart} /></Card>}
                {d.matrix && <MatrixView m={d.matrix} />}
                <Card title={d.table_title} flush className={d.table.columns.length > 9 ? "report-wide" : ""}><DataTable t={d.table} cell={d.day_rows ? dayCell : undefined} empty="За выбранный период по доступным вам данным ничего нет. Измените период или юридическое лицо." /></Card>
                {d.extras.map((e) => (
                  <Card key={e.title} title={e.title} flush><DataTable t={e} empty="Нет записей" /></Card>
                ))}
                {pend && pendMeta?.employee_id != null && (
                  <KindDialog who={String(d.table.rows[pend.row]?.[0] ?? "")} employeeId={pendMeta.employee_id} date={d.period.from} kind={pend.kind} onClose={() => setPend(null)} />
                )}
                <p className="muted small">Данные обновляются при каждом открытии. Записи в архиве в отчёты не попадают.</p>
              </>
            )}
          </QueryState>
        )}
      </div>
    </>
  );
}
