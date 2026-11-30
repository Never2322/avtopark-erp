import { FormEvent, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Volume2, KeyRound, LogOut, ShieldCheck, BellRing, BellOff, Send } from "lucide-react";
import { useAuth } from "../auth";
import { ApiError, post, errorText } from "../api";
import { Alert, Button, Card, Field, PageHeader, useForm, useToast } from "../ui";
import { playSound, setSound, useSound } from "../sound";
import { disablePush, enablePush, pushState, type PushState } from "../push";
import { appVersion, enableAppPush, isApp } from "../native";
import { ProfileEditor, useMyProfile } from "../components/ProfileEditor";
import { ChannelsCard } from "../components/ChannelsCard";

function PasswordForm({ forced }: { forced?: boolean }) {
  const { refresh } = useAuth();
  const toast = useToast();
  const f = useForm({ current_password: "", new_password: "", repeat: "" });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    f.clear();
    if (f.values.new_password !== f.values.repeat) return f.fail(new ApiError(422, "validation", "Новый пароль и повтор не совпадают", "repeat", { repeat: "Пароли не совпадают" }));
    try {
      await post("/auth/password", { current_password: f.values.current_password, new_password: f.values.new_password });
      toast.success("Пароль изменён");
      f.setValues({ current_password: "", new_password: "", repeat: "" });
      await refresh();
    } catch (err) {
      f.fail(err);
    }
  };
  return (
    <form className="stack" onSubmit={submit} style={{ maxWidth: 420 }}>
      {forced && <Alert tone="warning">Вам выдан временный пароль. Придумайте свой, чтобы продолжить работу.</Alert>}
      {f.formError && <Alert tone="error">{f.formError}</Alert>}
      <Field label={forced ? "Временный пароль" : "Текущий пароль"} error={f.errors.current_password}>
        <input className="input" type="password" autoComplete="current-password" value={f.values.current_password} onChange={(e) => f.set("current_password", e.target.value)} required />
      </Field>
      <Field label="Новый пароль" error={f.errors.new_password} hint="Не короче 8 символов, не совпадает с логином и не из простых вроде 12345678">
        <input className="input" type="password" autoComplete="new-password" value={f.values.new_password} onChange={(e) => f.set("new_password", e.target.value)} required />
      </Field>
      <Field label="Повторите новый пароль" error={f.errors.repeat}>
        <input className="input" type="password" autoComplete="new-password" value={f.values.repeat} onChange={(e) => f.set("repeat", e.target.value)} required />
      </Field>
      <div><Button variant="primary" type="submit" icon={KeyRound} disabled={!f.values.current_password || !f.values.new_password}>Сменить пароль</Button></div>
    </form>
  );
}

export function ForcedPassword() {
  const { me, logout } = useAuth();
  const nav = useNavigate();
  return (
    <div className="login-wrap">
      <div className="card login-card stack" style={{ maxWidth: 460 }}>
        <h1>Смена пароля</h1>
        <div className="muted">Здравствуйте, {me!.display_name || me!.login}.</div>
        <PasswordForm forced />
        <Button variant="ghost" icon={LogOut} onClick={async () => { await logout(); nav("/login"); }}>Выйти</Button>
      </div>
    </div>
  );
}

export function Profile() {
  const { me, logout } = useAuth();
  const profile = useMyProfile();
  const toast = useToast();
  const nav = useNavigate();
  const others = async () => {
    const r = await post<{ ended: number }>("/auth/logout-others");
    toast.success(r.ended ? `Завершено других входов: ${r.ended}` : "Других входов нет");
  };
  return (
    <>
      <PageHeader title="Профиль" sub={me!.display_name || me!.login} />
      <Card title="Мой профиль" className="pf-card">
        {profile.data ? <ProfileEditor profile={profile.data} /> : <span className="muted">Загрузка…</span>}
      </Card>
      <div className="grid cols-2">
        <Card title="Пароль"><PasswordForm /></Card>
        <div className="stack">
          <Card title="Доступ">
            <dl className="kv">
              <dt>Логин</dt><dd>{me!.login}</dd>
              <dt>Карточка сотрудника</dt><dd>{me!.employee_name ?? <span className="muted">не привязана</span>}</dd>
              <dt>Роли</dt>
              <dd>{me!.roles.length ? me!.roles.map((r, i) => (
                <div key={i}>{r.name} <span className="muted">— {r.legal_entity_id ? me!.legal_entities.find((e) => e.id === r.legal_entity_id)?.short_name ?? "юрлицо" : "все юрлица"}</span></div>
              )) : <span className="muted">нет</span>}</dd>
            </dl>
          </Card>
          <PushCard />
          <SoundCard />
          <ChannelsCard />
          <Card title="Входы">
            <p className="muted" style={{ marginBottom: 12 }}>Если входили с чужого или потерянного устройства, завершите все остальные входы.</p>
            <div className="row wrap">
              <Button icon={ShieldCheck} onClick={others}>Выйти на других устройствах</Button>
              <Button variant="danger" icon={LogOut} onClick={async () => { await logout(); nav("/login"); }}>Выйти здесь</Button>
            </div>
          </Card>
        </div>
      </div>
    </>
  );
}

/** Звуковые оповещения: включить, громкость, послушать. Настройка этого браузера. */
function SoundCard() {
  const s = useSound();
  return (
    <Card title="Звуковые оповещения">
      <div className="stack-sm">
        <label className="row" style={{ gap: 8, cursor: "pointer" }}>
          <input type="checkbox" checked={s.on} onChange={(e) => setSound({ on: e.target.checked })} /> Звенеть, когда приходит сообщение в чат или новое уведомление
        </label>
        <label className="sound-vol">
          <span className="muted small">Громкость</span>
          <input type="range" min={0} max={1} step={0.05} value={s.volume} disabled={!s.on} onChange={(e) => setSound({ volume: Number(e.target.value) })} />
          <span className="muted small">{Math.round(s.volume * 100)}%</span>
        </label>
        <div className="row wrap" style={{ gap: 6 }}>
          <Button size="sm" icon={Volume2} onClick={() => playSound("message", true)}>Сообщение в чате</Button>
          <Button size="sm" icon={Volume2} onClick={() => playSound("notice", true)}>Уведомление</Button>
        </div>
        <p className="muted small" style={{ margin: 0 }}>Настройка этого браузера: на телефоне и на компьютере — отдельно. Звук играет, пока сайт открыт хотя бы в одной вкладке.</p>
      </div>
    </Card>
  );
}

/** Уведомления браузера: приходят на это устройство, даже когда сайт закрыт. */
function PushCard() {
  if (isApp()) return <AppPushCard />;
  return <WebPushCard />;
}

/** В приложении «Контур»: уведомления через Firebase. */
function AppPushCard() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const ver = appVersion();
  const on = async () => {
    setBusy(true);
    const err = await enableAppPush(true);
    setBusy(false);
    if (err) toast.error(err); else toast.success("Уведомления включены на этом телефоне");
  };
  return (
    <Card title="Уведомления на телефон">
      <div className="stack-sm">
        <p style={{ margin: 0 }}>Сообщения из чатов и уведомления придут на телефон, даже когда приложение закрыто.</p>
        <div className="row wrap" style={{ gap: 6 }}>
          <Button variant="primary" icon={BellRing} loading={busy} onClick={on}>Включить уведомления</Button>
          <Button icon={Send} onClick={() => post("/push/test").then(() => toast.success("Проверочное уведомление отправлено"), (e) => toast.error(errorText(e)))}>Прислать проверочное</Button>
        </div>
        <p className="muted small" style={{ margin: 0 }}>Приложение «Контур»{ver ? ` ${ver}` : ""}. Интерфейс обновляется сам, по воздуху.</p>
      </div>
    </Card>
  );
}

/** В браузере: уведомления браузера (Web Push). */
function WebPushCard() {
  const toast = useToast();
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const refresh = () => pushState().then(setState).catch(() => setState("unsupported"));
  useEffect(() => { refresh(); }, []);
  const run = async (fn: () => Promise<string | null | void>, ok?: string) => {
    setBusy(true);
    try { const err = await fn(); if (err) toast.error(err); else if (ok) toast.success(ok); } catch (e) { toast.error(errorText(e)); }
    finally { setBusy(false); refresh(); }
  };
  const text: Record<PushState, string> = {
    on: "Включены на этом устройстве: сообщения из чатов и уведомления придут, даже когда сайт закрыт.",
    off: "Выключены на этом устройстве. Включите — и сообщения из чатов и уведомления будут приходить, даже когда сайт закрыт.",
    denied: "Браузер запретил уведомления этому сайту. Разрешите их в настройках сайта (значок замка слева от адреса), потом нажмите «Включить».",
    unsupported: "Этот браузер не умеет показывать уведомления сайта. Подойдут Chrome, Edge, Яндекс, Firefox, Safari.",
    "ios-install": "На iPhone уведомления приходят, только если сайт добавлен на экран «Домой»: в Safari нажмите «Поделиться» → «На экран Домой» и откройте сайт оттуда.",
    dev: "Уведомления работают на рабочем сайте (после «Запустить.bat»), в режиме разработки — нет.",
  };
  return (
    <Card title="Уведомления на телефон и компьютер">
      <div className="stack-sm">
        <p className={`push-state ${state ?? ""}`} style={{ margin: 0 }}>
          {state === "on" ? <BellRing size={16} aria-hidden /> : <BellOff size={16} aria-hidden />} {state ? text[state] : "Проверяю…"}
        </p>
        <div className="row wrap" style={{ gap: 6 }}>
          {(state === "off" || state === "denied") && <Button variant="primary" icon={BellRing} loading={busy} onClick={() => run(enablePush, "Уведомления включены")}>Включить уведомления</Button>}
          {state === "on" && <>
            <Button icon={Send} loading={busy} onClick={() => run(async () => { await post("/push/test"); return null; }, "Проверочное уведомление отправлено")}>Прислать проверочное</Button>
            <Button variant="ghost" icon={BellOff} loading={busy} onClick={() => run(disablePush, "Уведомления на этом устройстве выключены")}>Выключить</Button>
          </>}
        </div>
        <p className="muted small" style={{ margin: 0 }}>Включается отдельно на каждом устройстве: телефон, рабочий компьютер. Когда сайт открыт и на экране, всплывающих уведомлений нет — там звучит звук.</p>
      </div>
    </Card>
  );
}
