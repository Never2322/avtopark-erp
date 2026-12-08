// «Затраты на топливо» — по образцу «Затрат на спецтехнику»: окошки с лимитом на месяц и все траты списком.
// Топливо берётся само из журнала заправок; «Страховка и ТО» — счета с этой категорией и полисы ОСАГО и КАСКО из личных дел техники.
import { useNavigate } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Fuel, ShieldCheck, Upload } from "lucide-react";
import { get } from "../api";
import { fmtDate, fmtMoney, todayIso } from "../format";
import { useEntityParam, useUrlState } from "../hooks";
import { Badge, Button, Card, Empty, FilterChips, PageHeader, QueryState, Table } from "../ui";
import { BudgetBox } from "./Bills";
import { YearBudgetRow, type YearBudgets } from "./YearBudget";

interface BudgetItem { code: string; label: string; budget: number | null; spent: number; left: number | null }
interface Row { cat: string; cat_label: string; date: string; title: string; sub: string; amount: number; vehicle_id: number | null; vehicle: string; link: string }
interface Data {
  month: string; budget: { month: string; items: BudgetItem[]; can_edit: boolean } | null; year_budget?: YearBudgets | null; items: Row[]; found: number; total: number;
  counts: { fuel: number; insurance_to: number }; can: { add_bill: boolean; fuel_journal: boolean };
}
const shiftMonth = (m: string, delta: number) => { const [y, mo] = m.split("-").map(Number); const n = y * 12 + mo - 1 + delta; return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`; };

export function FuelCosts() {
  const nav = useNavigate();
  const qc = useQueryClient();
  const entity = useEntityParam();
  const [s, setS] = useUrlState({ month: "", cat: "" });
  const month = s.month || todayIso().slice(0, 7);
  const q = useQuery({
    queryKey: ["fuel-costs", month, s.cat, entity],
    queryFn: () => get<Data>("/costs/fuel", { month, category: s.cat, legal_entity_id: entity }),
    placeholderData: (p) => p,
  });
  const d = q.data;
  return (
    <>
      <PageHeader title="Затраты на топливо" sub="Топливо из журнала заправок, страховка и ТО: лимит на месяц, сколько потрачено и сколько осталось"
        actions={<>
          {d?.can.fuel_journal && <Button icon={Fuel} onClick={() => nav("/fuel-fills")}>Журнал заправок</Button>}
          {d?.can.add_bill && <Button variant="primary" icon={Upload} onClick={() => nav("/bills/new?kind=uploaded&category=insurance_to")}>Внести счёт на страховку или ТО</Button>}
        </>} />
      <Card flush>
        <div className="toolbar" style={{ padding: "14px 14px 0" }}>
          <div className="row" style={{ gap: 6 }}>
            <Button icon={ChevronLeft} aria-label="Прошлый месяц" onClick={() => setS({ month: shiftMonth(month, -1) })} />
            <input className="input compact" type="month" aria-label="Месяц" value={month} onChange={(e) => e.target.value && setS({ month: e.target.value })} />
            <Button icon={ChevronRight} aria-label="Следующий месяц" onClick={() => setS({ month: shiftMonth(month, 1) })} />
          </div>
        </div>
        <div style={{ padding: "12px 14px" }}>
          <FilterChips value={s.cat} onChange={(v) => setS({ cat: v })}
            options={[{ id: "", label: "Все" }, { id: "fuel", label: "Топливо", count: d?.counts.fuel }, { id: "insurance_to", label: "Страховка и ТО", count: d?.counts.insurance_to }]} />
        </div>
        <YearBudgetRow y={d?.year_budget} two onSaved={() => qc.invalidateQueries({ queryKey: ["fuel-costs"] })} />
        {d?.budget && (
          <div className="budget-boxes two">
            {d.budget.items.map((b) => (
              <BudgetBox key={`${d.budget!.month}-${b.code}`} b={b} month={d.budget!.month} can={d.budget!.can_edit} onSaved={() => qc.invalidateQueries({ queryKey: ["fuel-costs"] })} />
            ))}
          </div>
        )}
        <QueryState q={q}>
          {d && (d.items.length === 0 ? (
            <Empty icon={ShieldCheck} title="За этот месяц трат нет">Заправки попадают сюда сами из журнала заправок. Страховка — из полисов в личных делах техники
              (если указана стоимость), ТО — из счетов с категорией «Страховка и ТО».</Empty>
          ) : (
            <>
              <Table<Row> rows={d.items} rowKey={(r) => `${r.cat}-${r.date}-${r.title}-${r.amount}-${r.vehicle_id}`} onRowClick={(r) => r.link && nav(r.link)}
                columns={[
                  { key: "d", header: "Дата", render: (r) => <span className="nowrap">{fmtDate(r.date)}</span> },
                  { key: "c", header: "Категория", render: (r) => <Badge tone={r.cat === "fuel" ? "info" : "warning"}>{r.cat_label}</Badge> },
                  { key: "t", header: "Что", render: (r) => <div><strong>{r.title}</strong>{r.sub && <div className="muted small">{r.sub}</div>}</div> },
                  { key: "v", header: "Машина", hideSm: true, render: (r) => r.vehicle || <span className="muted">—</span> },
                  { key: "a", header: "Сумма, ₽", num: true, render: (r) => <strong>{fmtMoney(r.amount)}</strong> },
                ]} />
              <div className="row wrap sum-line"><span>Итого за месяц: <strong>{fmtMoney(d.total)} ₽</strong></span>
                {d.found > d.items.length && <span className="muted">показаны {d.items.length} самых свежих из {d.found}</span>}</div>
            </>
          ))}
        </QueryState>
      </Card>
    </>
  );
}
