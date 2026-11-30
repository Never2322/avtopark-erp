// Администратор: мобильное приложение «Контур». Ключ Firebase (для уведомлений на телефоны) и номер последней версии
// приложения со ссылкой на файл .apk — у кого версия старше, сайт в приложении предложит скачать новую.
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Smartphone, Trash2, Upload } from "lucide-react";
import { api, errorText, get, put, upload } from "../api";
import { Badge, Button, Card, Field, useToast } from "../ui";

type Fb = { configured: boolean; project_id: string; client_email: string; phones: number };
type Ver = { latest: string; url: string; note: string };

export function MobileAppAdmin() {
  const qc = useQueryClient();
  const toast = useToast();
  const fb = useQuery({ queryKey: ["firebase"], queryFn: () => get<Fb>("/push/firebase") });
  const ver = useQuery({ queryKey: ["app-version"], queryFn: () => get<Ver>("/push/app-version") });
  const pick = useRef<HTMLInputElement>(null);
  const [v, setV] = useState<Ver | null>(null);
  const cur = v ?? ver.data ?? { latest: "", url: "", note: "" };
  const [busy, setBusy] = useState(false);

  const uploadKey = async (f?: File) => {
    if (!f) return;
    const form = new FormData();
    form.append("file", f, f.name);
    try { await upload("/push/firebase", form); qc.invalidateQueries({ queryKey: ["firebase"] }); toast.success("Ключ Firebase сохранён"); }
    catch (e) { toast.error(errorText(e)); }
  };
  const removeKey = async () => {
    if (!window.confirm("Убрать ключ Firebase? Уведомления на телефоны перестанут приходить.")) return;
    try { await api("DELETE", "/push/firebase"); qc.invalidateQueries({ queryKey: ["firebase"] }); } catch (e) { toast.error(errorText(e)); }
  };
  const saveVer = async () => {
    setBusy(true);
    try { await put("/push/app-version", cur); qc.invalidateQueries({ queryKey: ["app-version"] }); setV(null); toast.success("Сохранено"); }
    catch (e) { toast.error(errorText(e)); } finally { setBusy(false); }
  };

  return (
    <Card title="Мобильное приложение «Контур»" icon={Smartphone}>
      <div className="stack">
        <div className="stack-sm">
          <strong>Уведомления на телефоны (Firebase)</strong>
          <div className="row wrap">
            {fb.data?.configured ? <Badge tone="success">Ключ загружен · {fb.data.project_id}</Badge> : <Badge tone="warning">Ключ не загружен — уведомления в приложение не приходят</Badge>}
            {fb.data && <span className="muted small">Телефонов с приложением: {fb.data.phones}</span>}
          </div>
          <p className="muted small" style={{ margin: 0 }}>Консоль Firebase → ⚙ Настройки проекта → «Сервисные аккаунты» → «Создать закрытый ключ». Загрузите скачанный JSON сюда. Ключ хранится на сервере и никому не показывается.</p>
          <div className="row wrap" style={{ gap: 6 }}>
            <input ref={pick} type="file" accept="application/json,.json" hidden onChange={(e) => { uploadKey(e.target.files?.[0]); e.target.value = ""; }} />
            <Button icon={Upload} onClick={() => pick.current?.click()}>{fb.data?.configured ? "Заменить ключ" : "Загрузить ключ"}</Button>
            {fb.data?.configured && <Button variant="ghost" icon={Trash2} onClick={removeKey}>Убрать</Button>}
          </div>
        </div>
        <div className="stack-sm">
          <strong>Новая версия приложения</strong>
          <p className="muted small" style={{ margin: 0 }}>Сайт в приложении обновляется сам. Новый файл .apk нужен, только если меняли само приложение (папка mobile). Укажите его номер и ссылку — у кого версия старше, в приложении появится «Вышла новая версия — Скачать».</p>
          <div className="form-grid">
            <Field label="Номер версии" hint="Например 1.0.42 — из названия файла .apk"><input className="input" value={cur.latest} placeholder="1.0.42" onChange={(e) => setV({ ...cur, latest: e.target.value.trim() })} /></Field>
            <Field label="Ссылка на файл .apk" hint="https://…"><input className="input" value={cur.url} placeholder="https://" onChange={(e) => setV({ ...cur, url: e.target.value })} /></Field>
            <Field label="Что нового" full><input className="input" value={cur.note} maxLength={300} onChange={(e) => setV({ ...cur, note: e.target.value })} /></Field>
          </div>
          <div><Button variant="primary" loading={busy} disabled={!v} onClick={saveVer}>Сохранить</Button></div>
        </div>
      </div>
    </Card>
  );
}
