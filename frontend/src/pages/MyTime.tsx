// «Мои часы» водителя: сколько часов он работал и ремонтировал и сколько за это начислено.
// Только просмотр: часы вносят директор, диспетчер или механик, сумма считается по тарифу водителя.
// Мусоровозам платят за тонны, а не за часы: у них страница называется «Мои тонны» и вместо часов показывает ходки (талоны весов)
// с тоннами и суммой за каждую.
import { useQuery } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Hammer, Truck, Weight } from "lucide-react";
import { get } from "../api";
import { fmtHM, fmtDate, fmtMoney, fmtNum, todayIso } from "../format";
import { Alert, Badge, Button, Card, Empty, PageHeader, QueryState } from "../ui";
import { useUrlState } from "../hooks";
import { useTonnage } from "./Tonnage";

interface TimeItem {
  id: number; work_date: string; kind: "work" | "repair"; kind_label: string; hours: number; vehicle: string; description: string; source: string; office_changed?: boolean;
  rate_text: string; amount: number | null; no_rate: boolean;
}
interface TimeTariff { id: number; name: string; unit: "hour" | "day" | "ton"; rate: number }
/** Мусоровозы: работа оплачивается по тоннам из талонов весов, а не по часам. */
interface TimeTons { by_tons: boolean; tons: number; tons_rate: number | null; tons_amount: number | null; tons_pending: number; tons_tariff: string; tons_rate_text?: string }
interface TimeData {
  month: string; title: string; items: TimeItem[];
  totals: { work_h: number; repair_h: number; work: number | null; repair: number | null; total: number | null };
  /** false — заработок водителю скрыт в «Ролях и правах»: показываем только часы и тонны */
  money?: boolean;
  tonnage: TimeTons | null;
  tariffs: { work: TimeTariff | null; repair: TimeTariff | null };
}

const shiftMonth = (m: string, delta: number) => { const [y, mo] = m.split("-").map(Number); const n = y * 12 + mo - 1 + delta; return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`; };
const UNIT_TEXT = { hour: "в час", day: "в сутки", ton: "за тонну" } as const;
const tariffText = (t: TimeTariff | null) => (t ? `${t.name}: ${fmtMoney(t.rate)} ₽ ${UNIT_TEXT[t.unit]}` : "не назначен");
const whoAdded = (s: string) => (s === "mechanic" ? " · внёс механик" : s === "staff" ? " · внесли в офисе" : "");

export function MyTime() {
  const [s, setS] = useUrlState({ month: "" });
  const month = s.month || todayIso().slice(0, 7);
  const q = useQuery({ queryKey: ["my-time", month], queryFn: () => get<TimeData>("/payroll/mine", { month }), placeholderData: (p) => p });
  const d = q.data;
  const byTons = !!d?.tonnage;
  const money = d?.money !== false;
  const rub = (v: number | null | undefined) => (money ? <span>{fmtMoney(v ?? 0)} ₽</span> : null);
  const tickets = useTonnage(month, byTons);
  const tons = tickets.data;
  return (
    <>
      {byTons
        ? <PageHeader title="Мои тонны" sub={money ? "Вам платят за привезённые тонны: каждая ходка — тонны с талона × ставка за тонну. Сумма за месяц идёт в зарплату" : "Сколько тонн вы привезли: каждая ходка — тонны с талона весов"} />
        : <PageHeader title="Мои часы" sub={money ? "Сколько часов вы работали и ремонтировали. Часы вносит директор или механик. Сумма считается по вашему тарифу, а в конце месяца идёт в зарплату" : "Сколько часов вы работали и ремонтировали. Часы вносит директор или механик"} />}
      <div className="toolbar">
        <div className="row" style={{ gap: 6 }}>
          <Button icon={ChevronLeft} aria-label="Прошлый месяц" onClick={() => setS({ month: shiftMonth(month, -1) })} />
          <input className="input compact" type="month" aria-label="Месяц" value={month} onChange={(e) => e.target.value && setS({ month: e.target.value })} />
          <Button icon={ChevronRight} aria-label="Следующий месяц" onClick={() => setS({ month: shiftMonth(month, 1) })} />
        </div>
      </div>
      <QueryState q={q}>
        {d && (
          <div className="stack">
            <div className="grid cols-3 pay-kpis">
              {d.tonnage ? (
                <Card><span className="muted small">Привезено тонн</span><strong className="pay-big">{fmtNum(d.tonnage.tons, 2)} т</strong>{rub(d.tonnage.tons_amount)}</Card>
              ) : (
                <Card><span className="muted small">Работа</span><strong className="pay-big">{fmtHM(d.totals.work_h)} ч</strong>{rub(d.totals.work)}</Card>
              )}
              {(!d.tonnage || d.totals.repair_h > 0) && <Card><span className="muted small">Ремонт</span><strong className="pay-big">{fmtHM(d.totals.repair_h)} ч</strong>{rub(d.totals.repair)}</Card>}
              {money && <Card><span className="muted small">Итого за {d.title}</span><strong className="pay-big">{fmtMoney(d.tonnage ? (d.tonnage.tons_amount ?? 0) + (d.totals.repair ?? 0) : d.totals.total ?? 0)} ₽</strong><span className="muted small">до вычета налогов</span></Card>}
            </div>
            {money && !d.tonnage && <p className="muted small">Ваши тарифы. Работа: {tariffText(d.tariffs.work)}. Ремонт: {tariffText(d.tariffs.repair)}.</p>}
            {d.tonnage && (
              <Alert tone="info">
                {!money ? <>Привезено {fmtNum(d.tonnage.tons, 2)} т. Тонны берутся с талонов весов.</> : d.tonnage.tons_rate_text
                  ? <>Оплата за тонны: {fmtNum(d.tonnage.tons, 2)} т ({d.tonnage.tons_rate_text}) = {fmtMoney(d.tonnage.tons_amount)} ₽. Тонны берутся с талонов весов.</>
                  : <>Привезено {fmtNum(d.tonnage.tons, 2)} т. Ставка за тонну вам пока не назначена, поэтому сумма не считается: скажите директору.</>}{d.totals.work_h > 0 && <> Часы работы ({fmtHM(d.totals.work_h)} ч) записываются, но отдельно не оплачиваются.</>}
                {d.tonnage.tons_pending > 0 && <> Талонов без веса: {d.tonnage.tons_pending}. {money ? "Они оплатятся, когда вес внесут." : "Тонны добавятся, когда вес внесут."}</>}
              </Alert>
            )}
            {money && !d.tonnage && (!d.tariffs.work || !d.tariffs.repair) && <Alert tone="warning">Не назначен тариф: {[!d.tariffs.work && "за работу", !d.tariffs.repair && "за ремонт"].filter(Boolean).join(" и ")}. Пока его нет, часы записываются, а сумма равна нулю. Скажите директору.</Alert>}
            {d.tonnage && (
              <Card flush title={`Ходки за ${d.title}`}>
                {!tons ? <div style={{ padding: 16 }} className="muted">Загрузка…</div> : tons.items.filter((x) => x.own !== false).length === 0
                  ? <Empty icon={Weight} title="Ходок за этот месяц нет">После ходки на полигон внесите талон: сфотографируйте его или впишите тонны на странице «Тоннаж».</Empty> : (
                  <ul className="time-list">
                    {tons.items.filter((x) => x.own !== false).map((it) => (
                      <li key={it.id} className="time-row">
                        <div className="time-main">
                          <strong>{fmtDate(it.date)}</strong>
                          <span>{it.tons != null ? `${fmtNum(it.tons, 3)} т` : <Badge tone="warning">вес ещё не внесён</Badge>}</span>
                          <span className="muted small"><Truck size={12} aria-hidden /> {it.vehicle_id_label.split(" · ")[0]}</span>
                        </div>
                        {money && <div className="time-pay">
                          <strong>{it.earned != null ? `${fmtMoney(it.earned)} ₽` : <span className="muted">—</span>}</strong>
                          {it.earned_rate != null && <span className="muted small">{fmtMoney(it.earned_rate)} ₽ за тонну</span>}
                        </div>}
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            )}
            {(!d.tonnage || d.items.length > 0) && <Card flush title={d.tonnage ? `Часы за ${d.title} (ремонт и учёт)` : `Записи за ${d.title}`}>
              {d.items.length === 0 ? <Empty icon={Hammer} title="Записей за этот месяц нет">Часы работы и ремонта вносит директор или механик. Если часов нет, а вы работали, скажите им.</Empty> : (
                <ul className="time-list">
                  {d.items.map((it) => (
                    <li key={it.id} className="time-row">
                      <div className="time-main">
                        <strong>{fmtDate(it.work_date)}</strong>
                        <Badge tone={it.kind === "repair" ? "warning" : "info"}>{it.kind_label}</Badge>
                        {it.office_changed && <Badge>тип изменён в офисе</Badge>}
                        <span>{fmtHM(it.hours)} ч</span>
                        {it.vehicle && <span className="muted small"><Truck size={12} aria-hidden /> {it.vehicle}</span>}
                      </div>
                      {it.description && <div className="muted small">{it.description}</div>}
                      {money && <div className="time-pay">
                        <strong>{it.no_rate ? <Badge tone="error">нет тарифа</Badge> : it.rate_text === "за тонны" ? <span className="muted">по тоннам</span> : `${fmtMoney(it.amount ?? 0)} ₽`}</strong>
                        <span className="muted small">{it.rate_text}{whoAdded(it.source)}</span>
                      </div>}
                    </li>
                  ))}
                </ul>
              )}
            </Card>}
          </div>
        )}
      </QueryState>
    </>
  );
}
