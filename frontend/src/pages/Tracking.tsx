// «Слежение»: машины на карте по данным «Автонавикс» (Wialon) и трек за день. Места обновляются сами раз в 30 секунд.
// Подключает администратор здесь же: «Подключить Автонавикс» → вход на сайте Автонавикс → возврат сюда с ключом доступа.
// Карта — Leaflet с картой OpenStreetMap: ей не нужен ключ (в отличие от 2ГИС в разделе «Карта»).
import { useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { ChevronLeft, ChevronRight, Fuel, Link2, MapPinned, Navigation, Plug, RefreshCw, Route, Search, Settings2, Unplug, X } from "lucide-react";
import { api, errorText, get, post, put } from "../api";
import { fmtDateLong, fmtDateTime, fmtNum, plural, todayIso } from "../format";
import { useEntityParam } from "../hooks";
import { Alert, Badge, Button, Card, Empty, Field, Modal, PageHeader, QueryState, Spinner, useToast } from "../ui";

interface Sync { at: string; added: number; error: string; skipped: { plate: string; kind: string; wialon: number; program?: number; message?: string }[] }
interface Config { connected: boolean; server: string; account: string; can_manage: boolean; linked: number; sync: Sync | null }
type State = "moving" | "parked" | "offline" | "no_data";
interface Pos { vehicle_id: number; plate: string; name: string; unit: string; lat: number | null; lon: number | null; speed: number; course: number; time: string | null; state: State; state_label: string;
  /** остаток топлива по датчикам уровня, л (null — датчика нет или он молчит) */
  fuel: number | null; fuel_sensor: boolean }
interface Track { points: [number, number, number, number][]; km: number; max_speed: number }

const STATE_TONE: Record<State, "success" | "info" | "warning" | "neutral"> = { moving: "success", parked: "info", offline: "warning", no_data: "neutral" };
const REFRESH_MS = 30_000;
const shiftDay = (iso: string, days: number) => { const d = new Date(iso + "T12:00:00"); d.setDate(d.getDate() + days); return d.toISOString().slice(0, 10); };

function ago(iso: string | null): string {
  if (!iso) return "нет данных";
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return "только что";
  if (min < 60) return `${min} мин назад`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} ч назад`;
  return fmtDateTime(iso);
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** Метка машины: кружок цвета состояния (у едущей — стрелка по курсу) и госномер. */
function carIcon(p: Pos, active: boolean) {
  const arrow = p.state === "moving" ? `<span class="trk-arrow" style="transform:rotate(${Math.round(p.course)}deg)"></span>` : "";
  return L.divIcon({
    className: "trk-marker-wrap",
    html: `<div class="trk-marker ${p.state} ${active ? "active" : ""}"><span class="trk-dot">${arrow}</span><span class="trk-plate">${esc(p.plate)}</span></div>`,
    iconSize: [0, 0], iconAnchor: [0, 0],
  });
}

/** Карта: метки машин, трек выбранной машины. Камера: при первом показе охватывает все машины, при выборе — к машине или треку. */
function TrackingMap({ items, active, track, onPick }: { items: Pos[]; active: number | null; track: Track | null; onPick: (id: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const marks = useRef(new Map<number, L.Marker>());
  const trackLayer = useRef<L.LayerGroup | null>(null);
  const fitted = useRef(false);
  const pick = useRef(onPick);
  pick.current = onPick;

  useEffect(() => {
    if (!box.current) return;
    const m = L.map(box.current, { zoomControl: true, attributionControl: true }).setView([55.03, 82.92], 11);
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© участники OpenStreetMap" }).addTo(m);
    trackLayer.current = L.layerGroup().addTo(m);
    map.current = m;
    const ro = new ResizeObserver(() => m.invalidateSize());
    ro.observe(box.current);
    const current = marks.current;
    return () => { ro.disconnect(); m.remove(); map.current = null; current.clear(); fitted.current = false; };
  }, []);

  useEffect(() => {
    const m = map.current;
    if (!m) return;
    const seen = new Set<number>();
    for (const p of items) {
      if (p.lat === null || p.lon === null) continue;
      seen.add(p.vehicle_id);
      const icon = carIcon(p, p.vehicle_id === active);
      const old = marks.current.get(p.vehicle_id);
      if (old) { old.setLatLng([p.lat, p.lon]); old.setIcon(icon); old.setZIndexOffset(p.vehicle_id === active ? 1000 : 0); }
      else {
        const mk = L.marker([p.lat, p.lon], { icon, title: `${p.plate} · ${p.state_label}`, keyboard: false }).addTo(m);
        mk.on("click", () => pick.current(p.vehicle_id));
        marks.current.set(p.vehicle_id, mk);
      }
    }
    for (const [id, mk] of marks.current) if (!seen.has(id)) { mk.remove(); marks.current.delete(id); }
    if (!fitted.current && seen.size) {
      const pts = items.filter((p) => p.lat !== null && p.lon !== null).map((p) => [p.lat!, p.lon!] as [number, number]);
      if (pts.length === 1) m.setView(pts[0], 14); else m.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 14 });
      fitted.current = true;
    }
  }, [items, active]);

  useEffect(() => {                                     // выбрали машину без трека — камера к ней
    const p = items.find((x) => x.vehicle_id === active);
    if (map.current && p && p.lat !== null && p.lon !== null && !track) map.current.setView([p.lat, p.lon], Math.max(map.current.getZoom(), 15));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    const layer = trackLayer.current, m = map.current;
    if (!layer || !m) return;
    layer.clearLayers();
    if (!track || track.points.length === 0) return;
    const line = track.points.map(([lat, lon]) => [lat, lon] as [number, number]);
    L.polyline(line, { color: "#2f80ed", weight: 4, opacity: 0.85 }).addTo(layer);
    const time = (t: number) => new Date(t * 1000).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    L.circleMarker(line[0], { radius: 7, color: "#fff", weight: 2, fillColor: "#27ae60", fillOpacity: 1 }).bindTooltip(`Начало ${time(track.points[0][2])}`).addTo(layer);
    L.circleMarker(line[line.length - 1], { radius: 7, color: "#fff", weight: 2, fillColor: "#eb5757", fillOpacity: 1 })
      .bindTooltip(`Конец ${time(track.points[track.points.length - 1][2])}`).addTo(layer);
    m.fitBounds(L.latLngBounds(line), { padding: [40, 40] });
  }, [track]);

  return <div ref={box} className="map-canvas trk-map" data-testid="tracking-map" />;
}

export function TrackingPage() {
  const qc = useQueryClient();
  const toast = useToast();
  const entity = useEntityParam();
  const [sp, setSp] = useSearchParams();
  const cfg = useQuery({ queryKey: ["tracking-config"], queryFn: () => get<Config>("/tracking/config") });
  const [connecting, setConnecting] = useState("");
  const [setup, setSetup] = useState(false);

  // возврат со страницы входа Автонавикс: ?access_token=… — сохраняем ключ и убираем его из адресной строки
  const returned = sp.get("access_token");
  const returnErr = sp.get("error") || sp.get("svc_error");
  useEffect(() => {
    if (!returned && !returnErr) return;
    setSp((old) => { const n = new URLSearchParams(old); ["access_token", "user_name", "svc_error", "error"].forEach((k) => n.delete(k)); return n; }, { replace: true });
    if (returnErr) { toast.error("Автонавикс не выдал доступ: вход отменён"); return; }
    setConnecting("Сохраняю ключ доступа…");
    put<{ account: string; units: number }>("/tracking/connect", { server: cfg.data?.server ?? "", token: returned })
      .then((r) => { toast.success(`Автонавикс подключён: ${r.account}, объектов ${r.units}`); qc.invalidateQueries({ queryKey: ["tracking-config"] }); setSetup(true); })
      .catch((e) => toast.error(errorText(e)))
      .finally(() => setConnecting(""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [returned, returnErr]);

  const c = cfg.data;
  return (
    <>
      <PageHeader title="Слежение" sub="Где сейчас машины и где они ездили — по данным «Автонавикс»"
        actions={c?.can_manage && c.connected ? <Button icon={Settings2} onClick={() => setSetup(true)}>Настроить</Button> : undefined} />
      <QueryState q={cfg}>
        {connecting ? <Spinner label={connecting} /> : c && (!c.connected
          ? (c.can_manage ? <ConnectCard server={c.server} /> : <Alert tone="info">Слежение ещё не подключено. Его подключает администратор на этой странице.</Alert>)
          : c.linked === 0 && !c.can_manage
            ? <Alert tone="info">Машины ещё не связаны с объектами Автонавикс. Это делает администратор: «Слежение → Настроить».</Alert>
            : <Live entity={entity} canManage={c.can_manage} onSetup={() => setSetup(true)} />)}
      </QueryState>
      {setup && c?.connected && <LinksModal config={c} onClose={() => setSetup(false)} />}
    </>
  );
}

/** Первое подключение: вход на сайте Автонавикс (ключ вернётся сам) или ключ, вставленный вручную. */
function ConnectCard({ server: initial }: { server: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [server, setServer] = useState(initial);
  const [manual, setManual] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const goLogin = async () => {
    setBusy(true); setErr("");
    try {
      const back = `${window.location.origin}/tracking`;
      const r = await get<{ url: string }>("/tracking/login-url", { redirect: back, server });
      window.location.href = r.url;
    } catch (e) { setErr(errorText(e)); setBusy(false); }
  };
  const saveToken = async () => {
    setBusy(true); setErr("");
    try {
      const r = await put<{ account: string; units: number }>("/tracking/connect", { server, token: token.trim() });
      toast.success(`Автонавикс подключён: ${r.account}, объектов ${r.units}`);
      qc.invalidateQueries({ queryKey: ["tracking-config"] });
    } catch (e) { setErr(errorText(e)); } finally { setBusy(false); }
  };
  return (
    <Card title="Подключить «Автонавикс»" icon={Plug}>
      <div className="stack">
        <p className="muted">
          Программа будет показывать машины на карте, трек за день и сама записывать пробег и моточасы.
          Вы войдёте на сайте Автонавикс своим логином и разрешите программе <strong>только просмотр</strong>. Пароль программа не видит.
        </p>
        {err && <Alert tone="error">{err}</Alert>}
        <Field label="Сайт мониторинга" hint="Где вы смотрите машины. Обычно менять не нужно.">
          <input className="input" value={server} onChange={(e) => setServer(e.target.value)} placeholder="https://ok.avtonavix.ru" />
        </Field>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <Button variant="primary" icon={Plug} loading={busy && !manual} onClick={goLogin}>Войти в Автонавикс и подключить</Button>
          <Button variant="ghost" onClick={() => setManual((v) => !v)}>У меня есть ключ доступа</Button>
        </div>
        {manual && (
          <div className="row" style={{ gap: 8, alignItems: "flex-end", flexWrap: "wrap" }}>
            <Field label="Ключ доступа (token) Wialon">
              <input className="input" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} />
            </Field>
            <Button variant="primary" loading={busy && manual} disabled={token.trim().length < 10} onClick={saveToken}>Подключить</Button>
          </div>
        )}
      </div>
    </Card>
  );
}

/** Карта и список машин; трек за день у выбранной. */
function Live({ entity, canManage, onSetup }: { entity: number | null | undefined; canManage: boolean; onSetup: () => void }) {
  const [active, setActive] = useState<number | null>(null);
  const [q, setQ] = useState("");
  const [day, setDay] = useState(todayIso());
  const [showTrack, setShowTrack] = useState(false);
  const pos = useQuery({
    queryKey: ["tracking-positions", entity], refetchInterval: REFRESH_MS, refetchIntervalInBackground: false,
    queryFn: () => get<{ items: Pos[]; updated_at: string }>("/tracking/positions", { legal_entity_id: entity ?? undefined }),
  });
  const track = useQuery({
    queryKey: ["tracking-track", active, day], enabled: showTrack && active !== null,
    queryFn: () => get<Track>("/tracking/track", { vehicle_id: active!, date: day }),
  });
  const items = useMemo(() => pos.data?.items ?? [], [pos.data]);
  const shown = useMemo(() => {
    const n = q.trim().toLowerCase().replace(/\s+/g, "");
    return n ? items.filter((p) => (p.plate + p.name + p.unit).toLowerCase().replace(/\s+/g, "").includes(n)) : items;
  }, [items, q]);
  const counts = useMemo(() => items.reduce((a, p) => ({ ...a, [p.state]: (a[p.state] ?? 0) + 1 }), {} as Partial<Record<State, number>>), [items]);
  const sel = items.find((p) => p.vehicle_id === active) ?? null;
  const pick = (id: number) => { setActive((cur) => (cur === id ? cur : id)); };

  if (pos.isLoading) return <Spinner label="Спрашиваю Автонавикс, где машины…" />;
  if (pos.error) return <Alert tone="error">{errorText(pos.error)}</Alert>;
  if (items.length === 0) return (
    <Empty icon={MapPinned} title="Машин на карте нет">
      {canManage ? <>Свяжите машины программы с объектами Автонавикс. <button type="button" className="linklike" onClick={onSetup}>Настроить</button></> : "Нет машин, связанных с Автонавикс, среди тех, что вам доступны."}
    </Empty>
  );
  return (
    <div className="map-layout">
      <div className="stack map-side">
        <div className="trk-summary">
          {(["moving", "parked", "offline"] as State[]).map((s) => (
            <span key={s} className={`trk-sum ${s}`}><b>{counts[s] ?? 0}</b> {s === "moving" ? "едут" : s === "parked" ? "стоят" : "нет связи"}</span>
          ))}
        </div>
        <label className="chat-search"><Search size={15} aria-hidden /><input className="input" placeholder="Госномер или марка" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        {sel && (
          <Card className="trk-sel" title={<span className="row" style={{ gap: 8 }}><Navigation size={16} aria-hidden /> {sel.plate}</span>}
            actions={<Button size="sm" variant="ghost" icon={X} aria-label="Снять выбор" onClick={() => { setActive(null); setShowTrack(false); }} />}>
            <div className="stack" style={{ gap: 8 }}>
              <div className="small">{sel.name}{sel.unit && sel.unit !== sel.plate && <span className="muted"> · в Автонавикс: {sel.unit}</span>}</div>
              <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                <Badge tone={STATE_TONE[sel.state]}>{sel.state_label}</Badge>
                {sel.state === "moving" && <span className="small"><b>{sel.speed}</b> км/ч</span>}
                <span className="muted small">{ago(sel.time)}</span>
              </div>
              {sel.fuel_sensor && (
                <div className="trk-fuel"><Fuel size={16} aria-hidden />
                  {sel.fuel != null ? <><b>{fmtNum(sel.fuel, 0)} л</b><span className="muted small">в баке по датчику</span></> : <span className="muted small">датчик топлива не передал значение</span>}
                </div>
              )}
              <div className="toolbar" style={{ gap: 6 }}>
                <Button size="sm" icon={ChevronLeft} aria-label="Предыдущий день" onClick={() => { setDay(shiftDay(day, -1)); setShowTrack(true); }} />
                <input className="input compact" type="date" aria-label="День трека" value={day} max={todayIso()} onChange={(e) => { if (e.target.value) { setDay(e.target.value); setShowTrack(true); } }} />
                <Button size="sm" icon={ChevronRight} aria-label="Следующий день" disabled={day >= todayIso()} onClick={() => { setDay(shiftDay(day, 1)); setShowTrack(true); }} />
              </div>
              {!showTrack ? <Button icon={Route} onClick={() => setShowTrack(true)}>Трек за {day === todayIso() ? "сегодня" : fmtDateLong(day)}</Button>
                : track.isLoading ? <Spinner label="Загружаю трек…" />
                : track.error ? <Alert tone="error">{errorText(track.error)}</Alert>
                : track.data && (track.data.points.length === 0
                  ? <div className="muted small">За {fmtDateLong(day)} машина не ездила (или трекер молчал).</div>
                  : <div className="trk-stats">
                      <div><b>{fmtNum(track.data.km)}</b><span>км по треку</span></div>
                      <div><b>{track.data.max_speed}</b><span>км/ч макс.</span></div>
                      <div><b>{track.data.points.length}</b><span>{plural(track.data.points.length, "точка", "точки", "точек")}</span></div>
                    </div>)}
              {showTrack && <Button size="sm" variant="ghost" onClick={() => setShowTrack(false)}>Скрыть трек</Button>}
            </div>
          </Card>
        )}
        <ul className="trk-list" aria-label="Машины">
          {shown.map((p) => (
            <li key={p.vehicle_id}>
              <button type="button" className={`trk-item ${p.vehicle_id === active ? "on" : ""}`} onClick={() => pick(p.vehicle_id)}>
                <span className={`trk-state ${p.state}`} aria-hidden />
                <span className="trk-item-main">
                  <strong>{p.plate}</strong>
                  <span className="muted small">{p.name}</span>
                </span>
                <span className="trk-item-side small">
                  {p.state === "moving" ? <b>{p.speed} км/ч</b> : <span>{p.state_label}</span>}
                  {p.fuel != null && <span className="trk-fuel-mini" title="Остаток топлива по датчику"><Fuel size={11} aria-hidden /> {fmtNum(p.fuel, 0)} л</span>}
                  <span className="muted">{ago(p.time)}</span>
                </span>
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="muted small">Ничего не нашлось</li>}
        </ul>
        <div className="muted small">Обновляется само раз в 30 секунд{pos.isFetching && " · обновляю…"}</div>
      </div>
      <TrackingMap items={items} active={active} track={showTrack ? track.data ?? null : null} onPick={pick} />
    </div>
  );
}

interface Unit { unit_id: number; name: string; km: number | null; hours: number | null }
interface Veh { id: number; plate: string; name: string; current_km: number | null; current_hours: number | null; hours_only: boolean;
  link: { unit: number; km_offset: number; hours_offset: number; mileage: boolean } | null; suggested_unit: number | null }
interface Row { unit: number | null; km_offset: number; hours_offset: number; mileage: boolean }

/** Администратор: какая машина какому объекту Автонавикс соответствует, поправки счётчиков, загрузка пробега, отключение. */
function LinksModal({ config, onClose }: { config: Config; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const data = useQuery({ queryKey: ["tracking-units"], queryFn: () => get<{ units: Unit[]; vehicles: Veh[] }>("/tracking/units") });
  const [rows, setRows] = useState<Record<number, Row>>({});
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState("");
  const [sync, setSync] = useState<Sync | null>(config.sync);
  useEffect(() => {
    if (!data.data) return;
    const r: Record<number, Row> = {};
    for (const v of data.data.vehicles) r[v.id] = v.link ? { unit: v.link.unit, km_offset: v.link.km_offset, hours_offset: v.link.hours_offset, mileage: v.link.mileage }
      : { unit: null, km_offset: 0, hours_offset: 0, mileage: true };
    setRows(r);
  }, [data.data]);
  const units = useMemo(() => new Map((data.data?.units ?? []).map((u) => [u.unit_id, u])), [data.data]);
  const vehicles = useMemo(() => {
    const n = q.trim().toLowerCase();
    const all = data.data?.vehicles ?? [];
    return n ? all.filter((v) => (v.plate + " " + v.name).toLowerCase().includes(n)) : all;
  }, [data.data, q]);
  const hints = (data.data?.vehicles ?? []).filter((v) => v.suggested_unit && rows[v.id]?.unit == null).length;
  const set = (id: number, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id], ...patch } }));
  const usedBy = useMemo(() => { const m = new Map<number, number>(); Object.entries(rows).forEach(([vid, r]) => r.unit != null && m.set(r.unit, Number(vid))); return m; }, [rows]);

  const autoLink = () => {
    const next = { ...rows };
    let n = 0;
    for (const v of data.data?.vehicles ?? []) if (v.suggested_unit && next[v.id]?.unit == null && !usedBy.has(v.suggested_unit)) { next[v.id] = { ...next[v.id], unit: v.suggested_unit }; n++; }
    setRows(next);
    toast.success(n ? `Связано по госномеру: ${n}. Проверьте и сохраните` : "Новых совпадений по госномеру нет");
  };
  const saveLinks = async () => {
    setBusy("save");
    try {
      const links = Object.entries(rows).filter(([, r]) => r.unit != null)
        .map(([vid, r]) => ({ vehicle_id: Number(vid), unit_id: r.unit!, km_offset: Number(r.km_offset) || 0, hours_offset: Number(r.hours_offset) || 0, mileage: r.mileage }));
      const res = await put<{ linked: number }>("/tracking/links", { links });
      toast.success(`Сохранено: связано машин ${res.linked}`);
      qc.invalidateQueries({ queryKey: ["tracking-config"] }); qc.invalidateQueries({ queryKey: ["tracking-positions"] }); qc.invalidateQueries({ queryKey: ["tracking-units"] });
    } catch (e) { toast.error(errorText(e)); } finally { setBusy(""); }
  };
  const syncNow = async () => {
    setBusy("sync");
    try { const r = await post<Sync>("/tracking/sync"); setSync(r); r.error ? toast.error(r.error) : toast.success(`Записано показаний: ${r.added}`); qc.invalidateQueries({ queryKey: ["tracking-config"] }); }
    catch (e) { toast.error(errorText(e)); } finally { setBusy(""); }
  };
  const disconnect = async () => {
    if (!window.confirm("Отключить Автонавикс? Карта и загрузка пробега остановятся. Связи машин сохранятся.")) return;
    setBusy("off");
    try { await api("DELETE", "/tracking/connect"); qc.invalidateQueries({ queryKey: ["tracking-config"] }); onClose(); }
    catch (e) { toast.error(errorText(e)); setBusy(""); }
  };

  return (
    <Modal title="Настройка слежения" wide onClose={onClose}
      footer={<>
        <Button variant="ghost" icon={Unplug} loading={busy === "off"} onClick={disconnect}>Отключить</Button>
        <span className="spacer" />
        <Button onClick={onClose}>Закрыть</Button>
        <Button variant="primary" loading={busy === "save"} disabled={!data.data} onClick={saveLinks}>Сохранить связи</Button>
      </>}>
      <div className="stack">
        <div className="muted small">Подключено: {config.server.replace("https://", "")}, учётная запись <b>{config.account || "—"}</b>.</div>
        <QueryState q={data}>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <label className="chat-search" style={{ flex: "1 1 220px" }}><Search size={15} aria-hidden /><input className="input" placeholder="Найти машину" value={q} onChange={(e) => setQ(e.target.value)} /></label>
            <Button icon={Link2} onClick={autoLink}>Связать по госномеру{hints ? ` (${hints})` : ""}</Button>
          </div>
          <div className="table-wrap trk-links">
            <table className="table">
              <thead><tr><th>Машина</th><th>Объект в Автонавикс</th><th>Пробег: Wialon / программа</th><th title="Прибавляется к счётчику Wialon, если он не совпадает со спидометром">Поправка, км</th><th>Моточасы: поправка</th><th title="Записывать пробег и моточасы в показания">В показания</th></tr></thead>
              <tbody>
                {vehicles.map((v) => {
                  const r = rows[v.id] ?? { unit: null, km_offset: 0, hours_offset: 0, mileage: true };
                  const u = r.unit != null ? units.get(r.unit) : undefined;
                  const kmW = u?.km ? u.km + (Number(r.km_offset) || 0) : null;
                  return (
                    <tr key={v.id}>
                      <td><strong>{v.plate}</strong><div className="muted small">{v.name}</div></td>
                      <td>
                        <select className="input compact" value={r.unit ?? ""} onChange={(e) => set(v.id, { unit: e.target.value ? Number(e.target.value) : null })} aria-label={`Объект для ${v.plate}`}>
                          <option value="">— не связана —</option>
                          {[...units.values()].map((x) => (
                            <option key={x.unit_id} value={x.unit_id} disabled={usedBy.has(x.unit_id) && usedBy.get(x.unit_id) !== v.id}>{x.name}{usedBy.has(x.unit_id) && usedBy.get(x.unit_id) !== v.id ? " (занят)" : ""}</option>
                          ))}
                        </select>
                        {r.unit == null && v.suggested_unit && <div className="small muted">Похож: {units.get(v.suggested_unit)?.name}</div>}
                      </td>
                      <td className="small">
                        {v.hours_only ? <span className="muted">только моточасы</span> : <>{kmW != null ? fmtNum(kmW, 0) : "—"} / {v.current_km != null ? fmtNum(v.current_km, 0) : "—"}</>}
                        {!v.hours_only && kmW != null && v.current_km != null && kmW < v.current_km && <div className="trk-warn">Wialon меньше — задайте поправку</div>}
                      </td>
                      <td><input className="input compact trk-num" type="number" step="1" value={r.km_offset} disabled={r.unit == null || v.hours_only} onChange={(e) => set(v.id, { km_offset: Number(e.target.value) })} aria-label={`Поправка пробега ${v.plate}`} /></td>
                      <td><input className="input compact trk-num" type="number" step="0.1" value={r.hours_offset} disabled={r.unit == null} onChange={(e) => set(v.id, { hours_offset: Number(e.target.value) })} aria-label={`Поправка моточасов ${v.plate}`} /></td>
                      <td><input type="checkbox" checked={r.mileage} disabled={r.unit == null} onChange={(e) => set(v.id, { mileage: e.target.checked })} aria-label={`Записывать пробег ${v.plate}`} /></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </QueryState>
        <Card title="Пробег и моточасы в показания" icon={RefreshCw}
          actions={<Button size="sm" icon={RefreshCw} loading={busy === "sync"} onClick={syncNow}>Загрузить сейчас</Button>}>
          <div className="small stack" style={{ gap: 6 }}>
            <div className="muted">Каждый вечер (после 21:00) программа сама записывает пробег и моточасы из Автонавикс в показания машин (источник «GPS»). Меньшее, чем уже записано, не пишется.</div>
            {sync && <div>Последняя загрузка: {fmtDateTime(sync.at)} — {sync.error ? <span className="trk-warn">{sync.error}</span> : <>записано {sync.added}</>}</div>}
            {sync && sync.skipped.length > 0 && (
              <ul className="trk-skipped">
                {sync.skipped.map((s, i) => (
                  <li key={i}><b>{s.plate}</b>: {s.message || `в Автонавикс ${fmtNum(s.wialon, 0)} ${s.kind === "km" ? "км" : "м·ч"}, а в программе уже ${fmtNum(s.program ?? 0, 0)} — нужна поправка`}</li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      </div>
    </Modal>
  );
}
