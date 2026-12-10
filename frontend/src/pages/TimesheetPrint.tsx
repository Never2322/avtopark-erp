// Печатная форма табеля: альбомный лист А4, сумма заработка за каждый день месяца, итоги и подписи.
import { useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Printer } from "lucide-react";
import { get } from "../api";
import { fmtMoney } from "../format";
import { Alert, Button, QueryState } from "../ui";
import { cellMoney, cellTons, fmtH, type Sheet, useTimesheetEntity } from "./Timesheet";

export function TimesheetPrint() {
  const nav = useNavigate();
  const { entity, month } = useTimesheetEntity();
  const q = useQuery({ queryKey: ["timesheet", entity, month], queryFn: () => get<Sheet>("/timesheet", { month, legal_entity_id: entity }), enabled: !!entity, retry: false });
  const d = q.data;
  const tons = d?.mode === "tons";
  useEffect(() => {
    if (d) document.title = `Табель ${d.title}`;
    return () => { document.title = "Контур"; };
  }, [d]);

  return (
    <div className="print-root">
      {/* лист альбомный: общее правило для портретных форм переопределяется только на этой странице */}
      <style>{"@media print { @page { size: A4 landscape; margin: 10mm; } }"}</style>
      <div className="print-bar no-print" style={{ maxWidth: 1123 }}>
        <Button icon={ArrowLeft} onClick={() => (window.history.length > 1 ? nav(-1) : nav("/timesheet"))}>Назад</Button>
        <Button variant="primary" icon={Printer} onClick={() => window.print()} disabled={!d}>Печать</Button>
        <span className="muted small">В окне печати выберите «Альбомная» ориентация, если она не выбралась сама; можно сохранить как PDF.</span>
      </div>
      {!entity ? <Alert tone="error">Нет доступа к табелю.</Alert> : (
        <QueryState q={q}>
          {d && (
            <div className="sheet ts-print">
              <div className="center"><strong>{d.legal_entity.full_name || d.legal_entity.name}</strong></div>
              <h1 className="center" style={{ textTransform: "uppercase" }}>Табель заработка</h1>
              <div className="center">за {d.title.toLowerCase()}, {tons ? "тонн (итог — рублей)" : "рублей"}</div>
              <table className="ptable ts-ptable">
                <thead>
                  <tr>
                    <th rowSpan={2} style={{ width: 28 }}>№</th>
                    <th rowSpan={2} style={{ textAlign: "left", minWidth: 150 }}>Сотрудник</th>
                    {d.days.map((x) => <th key={x.n} className={x.off ? "off" : ""}>{x.n}</th>)}
                    {tons ? <th rowSpan={2}>Тонн</th> : <><th rowSpan={2}>Работа, ч</th><th rowSpan={2}>Работа, ₽</th><th rowSpan={2}>Ремонт, ч</th><th rowSpan={2}>Ремонт, ₽</th></>}
                    <th rowSpan={2}>Итого, ₽</th>
                  </tr>
                  <tr>{d.days.map((x) => <th key={x.n} className={`wd ${x.off ? "off" : ""}`}>{x.wd}</th>)}</tr>
                </thead>
                <tbody>
                  {d.rows.map((r, i) => (
                    <tr key={r.employee_id}>
                      <td className="c">{i + 1}</td>
                      <td style={{ textAlign: "left" }}>{r.name}{r.position && <div className="cap">{r.position}</div>}</td>
                      {d.days.map((x) => <td key={x.n} className={`c ts-p ${x.off ? "off" : ""}`}>{tons ? cellTons(r.days[String(x.n)]?.tons) : cellMoney(r.days[String(x.n)]?.total ?? 0)}</td>)}
                      {tons ? <td className="num">{cellTons(r.totals.tons)}</td> : <>
                        <td className="num">{r.totals.work_h ? fmtH(r.totals.work_h) : ""}</td><td className="num">{r.totals.work ? fmtMoney(r.totals.work) : ""}</td>
                        <td className="num">{r.totals.repair_h ? fmtH(r.totals.repair_h) : ""}</td><td className="num">{r.totals.repair ? fmtMoney(r.totals.repair) : ""}</td></>}
                      <td className="num">{r.totals.total ? fmtMoney(r.totals.total) : ""}</td>
                    </tr>
                  ))}
                  <tr className="strong">
                    <td colSpan={2} style={{ textAlign: "right" }}>Итого за день</td>
                    {d.days.map((x) => <td key={x.n} className={`c ts-p ${x.off ? "off" : ""}`}>{tons ? cellTons(d.day_tons?.[String(x.n)]) : cellMoney(d.day_totals[String(x.n)] ?? 0)}</td>)}
                    {tons ? <td className="num">{cellTons(d.totals.tons)}</td> : <>
                      <td className="num">{fmtH(d.totals.work_h)}</td><td className="num">{fmtMoney(d.totals.work)}</td>
                      <td className="num">{fmtH(d.totals.repair_h)}</td><td className="num">{fmtMoney(d.totals.repair)}</td></>}
                    <td className="num">{fmtMoney(d.totals.total)}</td>
                  </tr>
                </tbody>
              </table>
              <p className="cap" style={{ marginTop: 6 }}>
                {tons ? "В клетке дня тонны, вывезенные сотрудником (у грузчика — тонны его машины). Итого, ₽ — зарплата за тонны по ставкам «Зарплаты мусоровозов», до вычета налогов."
                  : "В клетке дня сумма заработка за этот день по часам работы и ремонта (часы × тариф). Суммы до вычета налогов. Пустая клетка: часов за день не внесено."}
              </p>
              <div className="signs three">
                <div className="sign"><span>Ответственный</span><span className="line" /><span className="decode">(должность, подпись, расшифровка)</span></div>
                <div className="sign"><span>Руководитель</span><span className="line" /><span className="decode">(подпись, расшифровка)</span></div>
              </div>
            </div>
          )}
        </QueryState>
      )}
    </div>
  );
}
