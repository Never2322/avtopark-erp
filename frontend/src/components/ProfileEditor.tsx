// Мой профиль: имя (на сайте и в чатах), телефон (обязателен) и фото. Один и тот же редактор открывается окном в чатах
// и стоит карточкой на странице «Профиль». Сверху — «обложка» с большим фото и живым предпросмотром «как вас видят».
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Check, Phone, Sparkles, Trash2, Users, X } from "lucide-react";
import { api, ApiError, errorText, get, upload, apiUrl } from "../api";
import { Button, Modal, useToast } from "../ui";

export type Profile = { user_id: number; display_name: string; default_name: string; name: string; phone: string; avatar: boolean; limited: boolean };

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join("") || "?";

/** Мой профиль (общий для сайта и чатов). */
export const useMyProfile = () => useQuery({ queryKey: ["chat-profile"], queryFn: () => get<Profile>("/chats/me/profile"), staleTime: 60_000 });

/** Аватар: фото из профиля или первые буквы имени. ver — чтобы после смены фото браузер взял новое. */
export function Ava({ name, userId, group, size, ver, groupPhoto }: {
  name: string; userId?: number | null; group?: boolean; size?: "xs" | "sm" | "lg" | "xl"; ver?: number;
  /** фото общего чата: адрес картинки (если поставлено) */
  groupPhoto?: string | null;
}) {
  const [broken, setBroken] = useState<string | null>(null);
  const src = group ? groupPhoto ?? null : userId ? apiUrl(`/chats/avatar/${userId}${ver ? `?v=${ver}` : ""}`) : null;
  return (
    <span className={`chat-ava ${group ? "group" : ""} ${size ?? ""}`} aria-hidden>
      {src && broken !== src ? <img src={src} alt="" onError={() => setBroken(src)} />
        : group ? <Users size={size === "sm" || size === "xs" ? 14 : size === "lg" || size === "xl" ? 30 : 17} /> : src && broken !== src
        ? <img src={src} alt="" onError={() => setBroken(src)} />
        : initials(name)}
    </span>
  );
}

/** Телефон по-русски, пока человек печатает: 89131234567 → +7 913 123-45-67. Другие форматы не трогаем. */
function formatPhone(raw: string): string {
  const d = raw.replace(/\D/g, "");
  if (!/^[78]/.test(d) || d.length > 11 || raw.trim().startsWith("+") && !raw.trim().startsWith("+7")) return raw;
  const n = d.slice(1);
  let out = "+7";
  if (n.length) out += " " + n.slice(0, 3);
  if (n.length > 3) out += " " + n.slice(3, 6);
  if (n.length > 6) out += "-" + n.slice(6, 8);
  if (n.length > 8) out += "-" + n.slice(8, 10);
  return out;
}

/** Сам редактор. onDone — после сохранения (окно закрывается, на странице просто остаётся). */
export function ProfileEditor({ profile, required, onDone, onCancel, cancelLabel }: {
  profile: Profile; required?: boolean; onDone?: () => void; onCancel?: () => void; cancelLabel?: string;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState(profile.display_name);
  const [phone, setPhone] = useState(profile.phone);
  const [errs, setErrs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [ver, setVer] = useState(Date.now());
  const [hasAvatar, setHasAvatar] = useState(profile.avatar);
  const [loadingPhoto, setLoadingPhoto] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const shown = name.trim() || profile.default_name;
  const digits = phone.replace(/\D/g, "").length;
  const phoneOk = digits >= 10 && digits <= 15;
  const refresh = () => { for (const k of ["chat-profile", "chats", "chat", "chat-people"]) qc.invalidateQueries({ queryKey: [k] }); };

  const uploadAvatar = async (f: File | undefined) => {
    if (!f) return;
    if (!f.type.startsWith("image/")) { toast.error("Нужна картинка: JPEG, PNG или WebP"); return; }
    const form = new FormData();
    form.append("file", f, f.name);
    setLoadingPhoto(true);
    try { await upload("/chats/me/avatar", form); setHasAvatar(true); setVer(Date.now()); refresh(); toast.success("Фото обновлено"); }
    catch (e) { toast.error(errorText(e)); } finally { setLoadingPhoto(false); }
  };
  const removeAvatar = async () => {
    try { await api("DELETE", "/chats/me/avatar"); setHasAvatar(false); setVer(Date.now()); refresh(); } catch (e) { toast.error(errorText(e)); }
  };
  const save = async () => {
    setBusy(true); setErrs({});
    try { await api("PUT", "/chats/me/profile", { display_name: name, phone }); refresh(); toast.success("Профиль сохранён"); onDone?.(); }
    catch (e) {
      if (e instanceof ApiError && (e.fields || e.field)) setErrs(e.fields ?? { [e.field!]: e.message }); else toast.error(errorText(e));
    } finally { setBusy(false); }
  };

  return (
    <div className="pf">
      <div className="pf-cover" aria-hidden><i /><i /><i /></div>
      <div className="pf-top">
        <div className={`pf-photo ${loadingPhoto ? "busy" : ""}`}>
          <Ava name={shown} userId={hasAvatar ? profile.user_id : null} size="xl" ver={ver} />
          <button type="button" className="pf-cam" onClick={() => pick.current?.click()} aria-label={hasAvatar ? "Сменить фото" : "Выбрать фото"} title={hasAvatar ? "Сменить фото" : "Выбрать фото"}>
            <Camera size={17} />
          </button>
          {hasAvatar && <button type="button" className="pf-del" onClick={removeAvatar} aria-label="Убрать фото" title="Убрать фото"><Trash2 size={14} /></button>}
          <input ref={pick} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={(e) => { uploadAvatar(e.target.files?.[0]); e.target.value = ""; }} />
        </div>
        <div className="pf-who">
          <strong className="pf-name">{shown}</strong>
          <span className={`pf-phone ${phoneOk ? "" : "missing"}`}><Phone size={13} aria-hidden /> {phone.trim() || "телефон не указан"}</span>
          <span className="pf-hint"><Sparkles size={12} aria-hidden /> так вас видят на сайте и в чатах</span>
        </div>
      </div>

      {required && <div className="pf-warn"><Phone size={15} aria-hidden /> Укажите свой номер телефона: без него сообщения в чатах не отправляются.</div>}

      <div className="pf-fields">
        <label className={`pf-field ${errs.display_name ? "bad" : ""}`}>
          <span className="pf-label">Как вас зовут</span>
          <input className="input" value={name} maxLength={80} placeholder={profile.default_name} onChange={(e) => setName(e.target.value)} />
          <span className="pf-note">{errs.display_name || `Пусто — как в карточке: ${profile.default_name}`}</span>
        </label>
        <label className={`pf-field ${errs.phone ? "bad" : ""}`}>
          <span className="pf-label">Номер телефона <b>*</b></span>
          <span className="pf-input-wrap">
            <input className="input" type="tel" inputMode="tel" autoComplete="tel" value={phone} maxLength={40} placeholder="+7 913 123-45-67"
              onChange={(e) => setPhone(formatPhone(e.target.value))} />
            {phoneOk && <Check size={16} className="pf-ok" aria-label="Номер выглядит правильно" />}
          </span>
          <span className="pf-note">{errs.phone || "Обязательно: его видят собеседники и могут позвонить из чата"}</span>
        </label>
      </div>

      <div className="pf-preview" aria-label="Как выглядит ваше сообщение">
        <Ava name={shown} userId={hasAvatar ? profile.user_id : null} size="sm" ver={ver} />
        <div className="pf-bubble"><span className="pf-bubble-name">{shown}</span>Добрый день! Машина готова 🚛</div>
      </div>

      <div className="pf-actions">
        {onCancel && <Button icon={X} onClick={onCancel}>{cancelLabel ?? "Отмена"}</Button>}
        <Button variant="primary" icon={Check} loading={busy} onClick={save}>Сохранить</Button>
      </div>
    </div>
  );
}

/** Окно профиля (в чатах). */
export function ProfileModal({ profile, required, onClose }: { profile: Profile; required?: boolean; onClose: () => void }) {
  return (
    <Modal title="Мой профиль" onClose={onClose}>
      <ProfileEditor profile={profile} required={required} onDone={onClose} onCancel={onClose} cancelLabel={required ? "Позже" : "Отмена"} />
    </Modal>
  );
}
