// «Работа и ремонт за день»: в один день человек и работал на линии, и стоял на ремонте. Одной формой вносятся обе части —
// у каждой свои часы:минуты (в часе 60 минут) и свой тариф. Можно заполнить только одну. Сервер сохраняет обе записи или ни одной.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Hammer, Truck } from "lucide-react";
import { ApiError, errorText, get, post } from "../api";
import { useAuth } from "../auth";
import { todayIso } from "../format";
import { Alert, Button, Field, Modal, useToast } from "../ui";

type Opt = { id: number; label: string; group?: string };
const opts = (ref: string, entity?: number) => get<{ items: Opt[] }>(`/options/${ref}`, { legal_entity_id: entity });

export function WorkDayButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button icon={Hammer} onClick={() => setOpen(true)} title="Работа на линии и ремонт в один день: у каждого свои часы и тариф">Работа и ремонт за день</Button>
      {open && <WorkDayModal onClose={() => setOpen(false)} />}
    </>
  );
}

function WorkDayModal({ onClose }: { onClose: () => void }) {
  const { me, can, entityId } = useAuth();
  const qc = useQueryClient();
  const toast = useToast();
  const ents = me!.legal_entities.filter((e) => can("worklog.create", e.id));
  const [v, setV] = useState({
    legal_entity_id: String(entityId && ents.some((e) => e.id === entityId) ? entityId : ents.length === 1 ? ents[0].id : ""),
    work_date: todayIso(), employee_id: "", vehicle_id: "", work_hours: "", work_tariff_id: "", repair_hours: "", repair_tariff_id: "", description: "",
  });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [general, setGeneral] = useState("");
  const set = (k: keyof typeof v, val: string) => setV((x) => ({ ...x, [k]: val }));
  const ent = v.legal_entity_id ? Number(v.legal_entity_id) : undefined;
  const people = useQuery({ queryKey: ["options", "employee", ent ?? null], enabled: !!ent, queryFn: () => opts("employee", ent), staleTime: 30_000 });
  const vehicles = useQuery({ queryKey: ["options", "vehicle", ent ?? null], enabled: !!ent, queryFn: () => opts("vehicle", ent), staleTime: 30_000 });
  const tariffs = useQuery({ queryKey: ["options", "pay_tariff", null], queryFn: () => opts("pay_tariff"), staleTime: 30_000 });

  const save = useMutation({
    mutationFn: () => post<{ items: { kind_label: string; hours: string; amount: number }[] }>("/payroll/day", {
      legal_entity_id: Number(v.legal_entity_id), work_date: v.work_date, employee_id: Number(v.employee_id), vehicle_id: v.vehicle_id ? Number(v.vehicle_id) : null,
      work: { hours: v.work_hours.trim(), tariff_id: v.work_tariff_id ? Number(v.work_tariff_id) : null },
      repair: { hours: v.repair_hours.trim(), tariff_id: v.repair_tariff_id ? Number(v.repair_tariff_id) : null },
      description: v.description,
    }),
    onSuccess: (r) => {
      for (const k of ["worklog", "timesheet", "my-time", "hours-entry"]) qc.invalidateQueries({ queryKey: [k] });
      qc.invalidateQueries();
      toast.success(`Записано: ${r.items.map((x) => `${x.kind_label.toLowerCase()} ${x.hours} ч`).join(" и ")}`);
      onClose();
    },
    onError: (e) => {
      if (e instanceof ApiError && (e.fields || e.field)) { setErrs(e.fields ?? { [e.field!]: e.message }); setGeneral(e.fields ? "" : e.message); }
      else { setErrs({}); setGeneral(errorText(e)); }
    },
  });
  const ready = !!v.legal_entity_id && !!v.employee_id && (!!v.work_hours.trim() || !!v.repair_hours.trim());
  const tariffSelect = (key: "work_tariff_id" | "repair_tariff_id") => (
    <select className="input" value={v[key]} onChange={(e) => set(key, e.target.value)}>
      <option value="">Из карточки сотрудника</option>
      {tariffs.data?.items.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
    </select>
  );
  return (
    <Modal title="Работа и ремонт за день" onClose={onClose} wide
      footer={<><Button onClick={onClose}>Отмена</Button><Button variant="primary" loading={save.isPending} disabled={!ready} onClick={() => { setErrs({}); setGeneral(""); save.mutate(); }}>Записать</Button></>}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>Если в этот день сотрудник и работал на линии, и стоял на ремонте — впишите часы в обе части, у каждой свой тариф.
          Часы и минуты пишутся как 8:00, 7:30 или 0:45: в часе 60 минут. Одну из частей можно оставить пустой.</p>
        {general && <Alert tone="error">{general}</Alert>}
        <div className="form-grid">
          {ents.length > 1 && (
            <Field label="Юридическое лицо" error={errs.legal_entity_id}>
              <select className="input" value={v.legal_entity_id} onChange={(e) => setV((x) => ({ ...x, legal_entity_id: e.target.value, employee_id: "", vehicle_id: "" }))}>
                <option value="">Выберите</option>
                {ents.map((e) => <option key={e.id} value={e.id}>{e.short_name}</option>)}
              </select>
            </Field>
          )}
          <Field label="Дата" error={errs.work_date}><input className="input" type="date" max={todayIso()} value={v.work_date} onChange={(e) => set("work_date", e.target.value)} /></Field>
          <Field label="Сотрудник" error={errs.employee_id}>
            <select className="input" value={v.employee_id} disabled={!ent} onChange={(e) => set("employee_id", e.target.value)}>
              <option value="">{ent ? "Выберите сотрудника" : "Сначала юрлицо"}</option>
              {people.data?.items.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
          </Field>
          <Field label="Техника" error={errs.vehicle_id} hint="Можно не указывать">
            <select className="input" value={v.vehicle_id} disabled={!ent} onChange={(e) => set("vehicle_id", e.target.value)}>
              <option value="">Не указана</option>
              {vehicles.data?.items.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
            </select>
          </Field>
        </div>
        <div className="wd-parts">
          <section className="wd-part">
            <h3><Truck size={16} aria-hidden /> На линии (работа)</h3>
            <Field label="Часы:минуты" error={errs.work_hours} hint="Пусто — работы в этот день не было">
              <input className="input" inputMode="decimal" placeholder="8:00" value={v.work_hours} maxLength={6} onChange={(e) => set("work_hours", e.target.value)} />
            </Field>
            <Field label="Тариф за работу" error={errs.work_tariff_id}>{tariffSelect("work_tariff_id")}</Field>
          </section>
          <section className="wd-part">
            <h3><Hammer size={16} aria-hidden /> На ремонте</h3>
            <Field label="Часы:минуты" error={errs.repair_hours} hint="Пусто — ремонта в этот день не было">
              <input className="input" inputMode="decimal" placeholder="2:30" value={v.repair_hours} maxLength={6} onChange={(e) => set("repair_hours", e.target.value)} />
            </Field>
            <Field label="Тариф за ремонт" error={errs.repair_tariff_id}>{tariffSelect("repair_tariff_id")}</Field>
          </section>
        </div>
        <Field label="Что делали на ремонте" error={errs.description} hint={v.repair_hours.trim() ? "Для ремонта обязательно" : "Нужно, если есть часы ремонта"}>
          <textarea className="input" value={v.description} maxLength={500} onChange={(e) => set("description", e.target.value)} />
        </Field>
      </div>
    </Modal>
  );
}
