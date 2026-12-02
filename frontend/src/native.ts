// Интерфейс внутри мобильного приложения «Контур» (Tauri 2). В браузере всё здесь просто ничего не делает.
// - обновления интерфейса по воздуху: подтвердить, что сборка запустилась, проверить сервер, перейти на скачанную;
// - уведомления: разрешение Android и FCM-токен телефона → сервер;
// - версия самого приложения (оболочки): если вышла новая, сайт предложит скачать .apk.
import { API_ORIGIN, IN_APP, post } from "./api";

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
export type OtaResult =
  | { status: "up_to_date"; version: string }
  | { status: "ready"; version: string }
  | { status: "needs_shell"; version: string; min_shell: string };

const TOKEN_KEY = "erp.fcm-token";

function invoker(): Invoke | null {
  if (!IN_APP) return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: { invoke?: Invoke } };
  return w.__TAURI_INTERNALS__?.invoke ?? null;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const inv = invoker();
  if (!inv) throw new Error("Это работает только в приложении «Контур»");
  return inv<T>(cmd, args);
}

/** Открыт ли интерфейс внутри приложения «Контур». */
export const isApp = () => IN_APP;

/** Версия приложения (оболочки), например «1.0.42». В браузере — null. */
export function appVersion(): string | null {
  return (window as unknown as { __KONTUR__?: { shell?: string } }).__KONTUR__?.shell ?? null;
}

/** «1.0.42» < «1.1.3»? */
export function olderThan(a: string, b: string): boolean {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  return false;
}

// ---------------------------------------------------------------- обновления по воздуху

/** Интерфейс загрузился: сборка рабочая. Без этого приложение через два запуска вернётся на прошлую сборку. */
export async function otaConfirm(): Promise<void> {
  if (IN_APP) await call("ota_confirm").catch((e) => console.warn("ota_confirm", e));
}

/** Проверить сервер; новая сборка скачается и будет готова к применению. */
export async function otaCheck(): Promise<OtaResult | null> {
  if (!IN_APP) return null;
  try { return await call<OtaResult>("ota_check"); }
  catch (e) { console.warn("ota_check", e); return null; }
}

/** Перейти на скачанную сборку сейчас: страница перезагружается уже с новым интерфейсом. */
export async function otaApplyNow(): Promise<void> {
  if (await call<boolean>("ota_apply")) window.location.reload();
}

// ---------------------------------------------------------------- уведомления

/** Включить уведомления: разрешение Android 13+ и FCM-токен → сервер. Возвращает текст ошибки или null. */
export async function enableAppPush(ask = true): Promise<string | null> {
  if (!IN_APP) return "Это работает только в приложении «Контур»";
  try {
    const granted = await call<boolean>("plugin:notifications|is_permission_granted").catch(() => false);
    if (!granted) {
      if (!ask) return "no-permission";
      const r = await call<string>("plugin:notifications|request_permission");
      if (r !== "granted") return "Телефон не разрешил уведомления. Разрешите их: Настройки → Приложения → Контур → Уведомления";
    }
    const raw = await call<unknown>("plugin:notifications|register_for_push_notifications");
    const token = typeof raw === "string" ? raw : ((raw as { token?: string } | null)?.token ?? "");
    if (!token) return "Не получилось получить адрес телефона для уведомлений: в этой сборке не настроен Firebase";
    await post("/push/fcm", { token, device: `Приложение «Контур» ${appVersion() ?? ""}`.trim() });
    try { localStorage.setItem(TOKEN_KEY, token); } catch { /* без хранилища просто не отпишемся при выходе */ }
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** При выходе: этот телефон перестаёт получать уведомления того, кто вышел. */
export async function forgetAppPush(): Promise<void> {
  if (!IN_APP) return;
  let token = "";
  try { token = localStorage.getItem(TOKEN_KEY) ?? ""; localStorage.removeItem(TOKEN_KEY); } catch { /* нет хранилища */ }
  if (token) await post("/push/unsubscribe", { endpoint: "fcm:" + token }).catch(() => undefined);
}

// ---------------------------------------------------------------- файлы

/** В приложении ссылки на файлы сервера (Excel, вложения, копии) скачивает системный загрузчик Android: WebView сам этого не умеет.
 *  Файл ложится в «Загрузки», в шторке появляется уведомление. Ставится один раз при запуске. */
export function installAppDownloads(): void {
  const bridge = (window as unknown as { KonturAndroid?: { download(url: string): void } }).KonturAndroid;
  if (!IN_APP || !bridge) return;
  const prefix = API_ORIGIN + "/api/";
  document.addEventListener("click", (e) => {
    const a = (e.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!a || !a.href.startsWith(prefix)) return;
    e.preventDefault();
    bridge.download(a.href);
  }, true);
}

// ---------------------------------------------------------------- строка состояния телефона

type AndroidBridge = { download(url: string): void; safeArea?: () => string; statusBar?: (light: boolean) => void };
const androidBridge = () => (window as unknown as { KonturAndroid?: AndroidBridge }).KonturAndroid;

/** Отступ под часы и значки телефона: приложение Android сообщает, насколько интерфейс заходит под строку состояния.
 *  Дальше изменения (поворот экрана) главный экран приложения присылает сам. В старых версиях приложения метода нет — ничего не делаем. */
export function installSafeArea(): void {
  if (!androidBridge()) return;
  // в приложении отступы берём только от него: встроенный браузер Android сообщает env(safe-area-inset-*) в физических
  // пикселях, и шапка уезжала вниз в несколько раз дальше, чем нужно
  document.documentElement.classList.add("in-app");
  const raw = androidBridge()?.safeArea?.();
  if (!raw) return;
  const [top, bottom] = raw.split(",").map((x) => Math.max(0, Number(x) || 0));
  const s = document.documentElement.style;
  s.setProperty("--native-safe-top", `${top}px`);
  s.setProperty("--native-safe-bottom", `${bottom}px`);
}

/** Цвет значков строки состояния под тему: на светлой теме — тёмные, на тёмной — светлые. */
export function appStatusBar(light: boolean): void {
  try { androidBridge()?.statusBar?.(light); } catch { /* старая версия приложения */ }
}
