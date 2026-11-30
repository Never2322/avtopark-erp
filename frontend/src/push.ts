// Уведомления браузера: включить на этом устройстве, выключить, узнать состояние. Работает через служебный скрипт sw.js,
// поэтому только на собранном сайте (https или localhost), не в режиме разработки.
import { get, post } from "./api";

export type PushState = "unsupported" | "dev" | "denied" | "off" | "on" | "ios-install";

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function registration(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) return null;
  const have = await navigator.serviceWorker.getRegistration("/");
  if (have) return have;
  try { return await navigator.serviceWorker.register("/sw.js", { scope: "/" }); } catch { return null; }
}

export async function pushState(): Promise<PushState> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return isIOS() && !standalone() ? "ios-install" : "unsupported";
  }
  if (!import.meta.env.PROD) return "dev";
  if (Notification.permission === "denied") return "denied";
  const reg = await registration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  return sub ? "on" : "off";
}

const deviceName = () => {
  const ua = navigator.userAgent;
  const os = /Android/.test(ua) ? "Android" : isIOS() ? "iPhone/iPad" : /Windows/.test(ua) ? "Windows" : /Mac/.test(ua) ? "Mac" : "Linux";
  const br = /Edg\//.test(ua) ? "Edge" : /YaBrowser/.test(ua) ? "Яндекс" : /OPR\//.test(ua) ? "Opera" : /Firefox/.test(ua) ? "Firefox" : /Chrome/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "браузер";
  return `${br}, ${os}`;
};

/** Включить: спросить разрешение, подписаться, сообщить серверу. Возвращает текст ошибки или null. */
export async function enablePush(): Promise<string | null> {
  const perm = await Notification.requestPermission();
  if (perm !== "granted") return "Браузер не разрешил уведомления. Разрешите их в настройках сайта (значок замка в адресной строке)";
  const reg = await registration();
  if (!reg) return "Этот браузер не умеет показывать уведомления сайта";
  await navigator.serviceWorker.ready;
  const { key } = await get<{ key: string }>("/push/key");
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    try { sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }); }
    catch { return "Не получилось подключить уведомления. Попробуйте ещё раз или в другом браузере"; }
  }
  const j = sub.toJSON() as { endpoint: string; keys: { p256dh: string; auth: string } };
  await post("/push/subscribe", { endpoint: j.endpoint, keys: j.keys, device: deviceName() });
  return null;
}

export async function disablePush(): Promise<void> {
  const reg = await registration();
  const sub = reg ? await reg.pushManager.getSubscription() : null;
  if (!sub) return;
  try { await post("/push/unsubscribe", { endpoint: sub.endpoint }); } finally { await sub.unsubscribe(); }
}
