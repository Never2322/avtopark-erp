// Годовые лимиты: 12 месяцев подряд с выбранного месяца (не календарный год).
// Окошки по категориям стоят над месячными лимитами в «Затратах на спецтехнику», «Затратах на топливо» и «Затратах на УДС».
// «Общий бюджет» — отдельная страница: из годовой суммы вычитаются зарплаты, топливо и лимиты на запчасти, жидкости и расходники.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight, Landmark } from "lucide-react";
import { errorText, get, put } from "../api";
import { fmtMoney, todayIso } from "../format";
import { useUrlState } from "../hooks";
import { Button, Card, Empty, PageHeader, QueryState, useToast } from "../ui";

export interface YearItem { code: string; label: string; budget: number | null; start: string | null; period: string; spent: number; left: number | null }
export interface YearBudgets { month: string; items: YearItem[]; can_edit: boolean }

const MONTHS = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
export const shiftMonth = (m: string, delta: number) => { const [y, mo] = m.split("-").map(Number); const n = y * 12 + mo - 1 + delta; return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`; };
const periodOf = (start: string) => { const end = shiftMonth(start, 11); return `${MONTHS[+start.slice(5) - 1]} ${start.slice(0, 4)} – ${MONTHS[+end.slice(5) - 1]} ${end.slice(0, 4)}`; };
const asText = (v: number | null) => (v != null ? String(v).replace(".", ",") : "");

/** Сумма на 12 месяцев и первый месяц периода. Сохраняется, когда уходишь из поля. */
function YearInputs({ budget, start, month, label, save }: { budget: number | null; start: string | null; month: string; label: string;
  save: (body: { start: string; old_start: string | null; amount: string | null }) => Promise<void> }) {
  const [v, setV] = useState<string | null>(null);
  const [from, setFrom] = useState<string | null>(null);
  const first = from ?? start ?? month;
  const shown = v ?? asText(budget);
  const commit = async (amount: string, nextStart: string) => {
    if (amount.trim() === asText(budget) && nextStart === (start ?? month)) { setV(null); return; }
    if (!amount.trim() && budget == null) { setV(null); return; }       // пусто и не было: сохранять нечего
    try { await save({ start: nextStart, old_start: start, amount: amount.trim() || null }); } finally { setV(null); setFrom(null); }
  };
  return (
    <>
      <label className="budget-input">
        <span className="muted small">Выделено на 12 месяцев, ₽</span>
        <input className="input compact" inputMode="decimal" placeholder="впишите сумму" value={shown} aria-label={`Годовой лимит: ${label}, ₽`}
          onChange={(e) => setV(e.target.value)} onBlur={() => v !== null && commit(v, first)}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); if (e.key === "Escape") setV(null); }} />
      </label>
      <label className="budget-input">
        <span className="muted small">Первый месяц периода</span>
        <input className="input compact" type="month" value={first} aria-label={`Начало годового периода: ${label}`}
          onChange={(e) => { if (!e.target.value) return; setFrom(e.target.value); if (budget != null || (v ?? "").trim()) commit(v ?? asText(budget), e.target.value); }} />
      </label>
      <span className="muted small">Период: {periodOf(first)}</span>
    </>
  );
}

/** Годовой лимит по категории: из него вычитается всё потраченное в категории за 12 месяцев периода. */
export function YearBudgetBox({ b, month, can, onSaved }: { b: YearItem; month: string; can: boolean; onSaved: () => void }) {
  const toast = useToast();
  const over = b.left != null && b.left < 0;
  const save = async (body: { start: string; old_start: string | null; amount: string | null }) => {
    try { await put("/bills/budget/year", { category: b.code, ...body }); onSaved(); } catch (e) { toast.error(errorText(e)); }
  };
  return (
    <div className={`budget-box year cat-${b.code} ${over ? "over" : ""}`}>
      <span className="budget-title">{b.label} · на год</span>
      {can ? <YearInputs key={`${b.start}-${b.budget}`} budget={b.budget} start={b.start} month={month} label={b.label} save={save} />
        : <span className="muted small">Выделено: {b.budget != null ? `${fmtMoney(b.budget)} ₽ (${b.period})` : "не задано"}</span>}
      <span className="budget-line"><span className="muted small">Потрачено за период</span><strong>{fmtMoney(b.spent)} ₽</strong></span>
      <span className="budget-line"><span className="muted small">{over ? "Перерасход" : "Осталось"}</span>
        <strong className="budget-left">{b.left == null ? "—" : `${fmtMoney(Math.abs(b.left))} ₽`}</strong></span>
      {b.budget ? <div className="budget-bar"><span style={{ width: `${Math.min(100, Math.round((b.spent / b.budget) * 100))}%` }} /></div> : null}
    </div>
  );
}

/** Ряд годовых окошек с подписью: ставится над месячными лимитами. */
export function YearBudgetRow({ y, two, onSaved }: { y: YearBudgets | null | undefined; two?: boolean; onSaved: () => void }) {
  if (!y) return null;
  return (
    <>
      <p className="budget-group-title">Лимит на год <span className="muted small">— 12 месяцев с выбранного месяца, не календарный год</span></p>
      <div className={`budget-boxes ${two ? "two" : ""}`}>
        {y.items.map((b) => <YearBudgetBox key={`${b.code}-${b.start}-${b.budget}`} b={b} month={y.month} can={y.can_edit} onSaved={onSaved} />)}
      </div>
      <p className="budget-group-title">Лимит на месяц</p>
    </>
  );
}

interface Line { code: string; label: string; amount: number | null; note: string; spent: number | null }
interface General {
  month: string; budget: number | null; start: string | null; end: string | null; period: string; lines: Line[]; used: number; left: number | null;
  incomplete: boolean; can_edit: boolean;
}

/** Страница «Общий бюджет». */
export function GeneralBudget() {
  const toast = useToast();
  const qc = useQueryClient();
  const [s, setS] = useUrlState({ month: "" });
  const month = s.month || todayIso().slice(0, 7);
  const q = useQuery({ queryKey: ["general-budget", month], queryFn: () => get<General>("/budget/general", { month }), placeholderData: (p) => p });
  const d = q.data;
  const save = async (body: { start: string; old_start: string | null; amount: string | null }) => {
    try { await put("/budget/general", body); qc.invalidateQueries({ queryKey: ["general-budget"] }); } catch (e) { toast.error(errorText(e)); }
  };
  const over = d?.left != null && d.left < 0;
  return (
    <>
      <PageHeader title="Общий бюджет" sub="Годовой лимит на 12 месяцев подряд с выбранного месяца. Из него вычитаются зарплаты, топливо и лимиты на запчасти, жидкости и расходники" />
      <Card flush>
        <div className="toolbar" style={{ padding: "14px 14px 0" }}>
          <div className="row" style={{ gap: 6 }}>
            <Button icon={ChevronLeft} aria-label="Прошлый месяц" onClick={() => setS({ month: shiftMonth(month, -1) })} />
            <input className="input compact" type="month" aria-label="Месяц" value={month} onChange={(e) => e.target.value && setS({ month: e.target.value })} />
            <Button icon={ChevronRight} aria-label="Следующий месяц" onClick={() => setS({ month: shiftMonth(month, 1) })} />
          </div>
          <span className="muted small">Показан период, в который входит этот месяц</span>
        </div>
        <QueryState q={q}>
          {d && (
            <div className="general-budget">
              <div className={`budget-box year cat-total ${over ? "over" : ""}`}>
                <span className="budget-title">Общий бюджет на год</span>
                {d.can_edit ? <YearInputs key={`${d.start}-${d.budget}`} budget={d.budget} start={d.start} month={d.month} label="общий бюджет" save={save} />
                  : <span className="muted small">Выделено: {d.budget != null ? `${fmtMoney(d.budget)} ₽ (${d.period})` : "не задано"}</span>}
                <span className="budget-line"><span className="muted small">Вычтено</span><strong>{fmtMoney(d.used)} ₽</strong></span>
                <span className="budget-line"><span className="muted small">{over ? "Перерасход" : "Осталось"}</span>
                  <strong className="budget-left">{d.left == null ? "—" : `${fmtMoney(Math.abs(d.left))} ₽`}</strong></span>
                {d.budget ? <div className="budget-bar"><span style={{ width: `${Math.min(100, Math.round((d.used / d.budget) * 100))}%` }} /></div> : null}
              </div>
              {d.budget == null ? (
                <Empty icon={Landmark} title="Общий бюджет на этот период не задан">
                  {d.can_edit ? "Впишите сумму на 12 месяцев и выберите первый месяц периода. Из неё будут вычитаться зарплаты, топливо и лимиты на запчасти, жидкости и расходники."
                    : "Его задаёт директор."}
                </Empty>
              ) : (
                <div className="general-lines">
                  <p className="budget-group-title">Что вычитается за {d.period}</p>
                  {d.lines.map((l) => (
                    <div key={l.code} className="general-line">
                      <div><strong>{l.label}</strong><div className="muted small">{l.note}{l.spent != null && l.amount !== l.spent && `; потрачено ${fmtMoney(l.spent)} ₽`}</div></div>
                      <strong className="nowrap">{l.amount == null ? "—" : `− ${fmtMoney(l.amount)} ₽`}</strong>
                    </div>
                  ))}
                  {d.incomplete && <p className="muted small">Часть строк не вычтена: на них у вас нет права. Полную картину видит директор.</p>}
                </div>
              )}
            </div>
          )}
        </QueryState>
      </Card>
    </>
  );
}
