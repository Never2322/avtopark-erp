//! Обновления интерфейса «по воздуху».
//!
//! Интерфейс приложения — это собранный сайт (React + Vite), он вшит в `.apk`. Сервер при каждой выкладке сайта
//! кладёт рядом архив той же сборки: `/app-bundle/bundle.tar.gz` и `/app-bundle/manifest.json`
//! (номер сборки, SHA-256, размер, минимальная версия приложения).
//!
//! Порядок работы:
//! 1. `check` скачивает манифест; если на сервере другая сборка — качает архив, сверяет размер и SHA-256,
//!    распаковывает во временную папку и только потом переименовывает её в `ota/<сборка>`. Сборка становится «ожидающей».
//! 2. При следующем запуске (или по `apply_now`) ожидающая сборка становится текущей, но ещё не подтверждённой.
//! 3. Интерфейс, успешно загрузившись, вызывает `confirm`. Если сборка дважды не подтвердилась (не запускается),
//!    приложение откатывается на предыдущую подтверждённую или на вшитую в `.apk`.
//!
//! Модуль не зависит от Tauri: его можно проверять обычными тестами.

use std::cmp::Ordering;
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, RwLock};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Не принимаем архивы больше этого (защита от ошибки на сервере или подмены).
pub const MAX_BUNDLE_BYTES: u64 = 64 * 1024 * 1024;
/// Сколько запусков подряд сборка может не подтвердиться, прежде чем откатимся.
pub const MAX_UNCONFIRMED_BOOTS: u32 = 2;
const STATE_FILE: &str = "state.json";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    /// Сборка, которой пользуемся (None — вшитая в приложение).
    pub current: Option<String>,
    /// Последняя подтверждённая сборка до текущей: на неё откатываемся.
    pub previous: Option<String>,
    /// Скачанная и проверенная, ждёт следующего запуска.
    pub pending: Option<String>,
    /// Текущая сборка хотя бы раз успешно запустилась.
    pub confirmed: bool,
    /// Сколько раз текущая сборка запускалась без подтверждения.
    pub boots: u32,
}

impl State {
    /// Шаг при запуске приложения: ожидающая сборка становится текущей; если текущая так и не подтвердилась — откат.
    pub fn on_start(&mut self) {
        if let Some(next) = self.pending.take() {
            self.promote(next);
        }
        if self.current.is_some() && !self.confirmed {
            self.boots += 1;
            if self.boots > MAX_UNCONFIRMED_BOOTS {
                log::warn!("сборка {:?} не запускается — откат на {:?}", self.current, self.previous);
                self.current = self.previous.take();
                self.confirmed = true;
                self.boots = 0;
            }
        }
    }

    fn promote(&mut self, next: String) {
        if self.confirmed {
            self.previous = self.current.take();
        }
        self.current = Some(next);
        self.confirmed = false;
        self.boots = 0;
    }

    /// Сборки, которые надо хранить на диске; остальные можно удалить.
    pub fn kept(&self) -> Vec<&str> {
        [&self.current, &self.previous, &self.pending].into_iter().flatten().map(String::as_str).collect()
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct Manifest {
    /// Номер сборки интерфейса, например `20261201153000-a1b2c3d`: строки сравниваются по порядку символов.
    pub version: String,
    /// SHA-256 архива в шестнадцатеричном виде.
    pub sha256: String,
    /// Размер архива в байтах.
    pub size: u64,
    /// С какой версии приложения (оболочки) эта сборка работает.
    #[serde(default)]
    pub min_shell: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CheckResult {
    /// На сервере та же сборка, что у нас.
    UpToDate { version: String },
    /// Новая сборка скачана и применится при следующем запуске (или по `apply_now`).
    Ready { version: String },
    /// Новой сборке нужна более новая версия приложения: обновить можно только новым `.apk`.
    NeedsShell { version: String, min_shell: String },
}

#[derive(Debug)]
pub enum OtaError {
    Io(io::Error),
    BadManifest(String),
    TooBig(u64),
    SizeMismatch { expected: u64, got: u64 },
    HashMismatch,
    NoIndex,
    UnsafePath(String),
}

impl std::fmt::Display for OtaError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OtaError::Io(e) => write!(f, "ошибка файлов: {e}"),
            OtaError::BadManifest(e) => write!(f, "неверное описание обновления: {e}"),
            OtaError::TooBig(n) => write!(f, "обновление слишком большое: {n} байт"),
            OtaError::SizeMismatch { expected, got } => write!(f, "размер не совпал: ждали {expected}, пришло {got}"),
            OtaError::HashMismatch => write!(f, "контрольная сумма не совпала — архив повреждён"),
            OtaError::NoIndex => write!(f, "в архиве нет index.html"),
            OtaError::UnsafePath(p) => write!(f, "в архиве недопустимый путь: {p}"),
        }
    }
}

impl std::error::Error for OtaError {}

impl From<io::Error> for OtaError {
    fn from(e: io::Error) -> Self {
        OtaError::Io(e)
    }
}

/// Сравнение версий вида `1.2.3` по числам (недостающие части — нули, нечисловые — нули).
pub fn cmp_semver(a: &str, b: &str) -> Ordering {
    let parse = |s: &str| -> [u64; 3] {
        let mut out = [0u64; 3];
        for (i, part) in s.trim().split('.').take(3).enumerate() {
            out[i] = part.parse().unwrap_or(0);
        }
        out
    };
    parse(a).cmp(&parse(b))
}

/// Номер сборки годится как имя папки: только буквы, цифры, точка, дефис и подчёркивание.
pub fn valid_version(v: &str) -> bool {
    !v.is_empty() && v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')) && v != "." && v != ".."
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(Sha256::digest(data))
}

/// Распаковывает `.tar.gz` в папку. Путь каждого файла проверяется: никаких `..`, абсолютных путей и ссылок.
pub fn unpack_tar_gz(data: &[u8], dest: &Path) -> Result<(), OtaError> {
    fs::create_dir_all(dest)?;
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(data));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        if !path.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
            return Err(OtaError::UnsafePath(path.display().to_string()));
        }
        // «./assets/app.js» → «assets/app.js»: на Linux (и на Android) путь вида «папка/.» не создаётся, если папки ещё нет
        let rel: PathBuf = path.components().filter(|c| matches!(c, Component::Normal(_))).collect();
        if rel.as_os_str().is_empty() {
            continue;                                              // сама папка архива «./» — уже есть
        }
        let kind = entry.header().entry_type();
        let target = dest.join(&rel);
        if kind.is_dir() {
            fs::create_dir_all(&target)?;
        } else if kind.is_file() {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut buf = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut buf)?;
            fs::write(&target, buf)?;
        } else {
            return Err(OtaError::UnsafePath(format!("{} (не файл и не папка)", path.display())));
        }
    }
    Ok(())
}

/// Хранилище обновлений на телефоне: `<данные приложения>/ota/`.
pub struct Ota {
    root: PathBuf,
    bundled: String,
    state: Mutex<State>,
    active: RwLock<Option<PathBuf>>,
}

impl Ota {
    /// Открыть хранилище при запуске приложения. `bundled` — номер сборки, вшитой в `.apk`.
    pub fn open(root: PathBuf, bundled: String) -> Self {
        let mut state: State = fs::read(root.join(STATE_FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        state.on_start();
        // Вшитая в новый .apk сборка новее скачанной — пользуемся вшитой.
        if let Some(cur) = state.current.clone() {
            if cur.as_str() <= bundled.as_str() || !root.join(&cur).join("index.html").is_file() {
                state = State::default();
            }
        }
        let ota = Ota { root, bundled, state: Mutex::new(state), active: RwLock::new(None) };
        ota.save();
        ota.refresh_active();
        ota.cleanup();
        ota
    }

    /// Папка текущей сборки; None — пользуемся вшитой в приложение.
    pub fn active_dir(&self) -> Option<PathBuf> {
        self.active.read().ok().and_then(|a| a.clone())
    }

    /// Номер сборки, которой пользуемся сейчас.
    pub fn version(&self) -> String {
        self.lock().current.clone().unwrap_or_else(|| self.bundled.clone())
    }

    pub fn bundled(&self) -> &str {
        &self.bundled
    }

    pub fn state(&self) -> State {
        self.lock().clone()
    }

    /// Интерфейс загрузился — текущая сборка годная.
    pub fn confirm(&self) {
        let mut s = self.lock();
        if !s.confirmed {
            s.confirmed = true;
            s.boots = 0;
            drop(s);
            self.save();
        }
    }

    /// Решить по манифесту, нужно ли что-то качать. None — качать надо.
    pub fn plan(&self, manifest: &Manifest, shell: &str) -> Result<Option<CheckResult>, OtaError> {
        if !valid_version(&manifest.version) || manifest.sha256.len() != 64 {
            return Err(OtaError::BadManifest(format!("версия {:?}", manifest.version)));
        }
        if manifest.size > MAX_BUNDLE_BYTES {
            return Err(OtaError::TooBig(manifest.size));
        }
        let s = self.lock();
        let have = s.current.clone().unwrap_or_else(|| self.bundled.clone());
        if manifest.version == have {
            return Ok(Some(CheckResult::UpToDate { version: have }));
        }
        if s.pending.as_deref() == Some(manifest.version.as_str()) {
            return Ok(Some(CheckResult::Ready { version: manifest.version.clone() }));
        }
        if let Some(min) = manifest.min_shell.as_deref() {
            if cmp_semver(shell, min) == Ordering::Less {
                return Ok(Some(CheckResult::NeedsShell { version: manifest.version.clone(), min_shell: min.to_string() }));
            }
        }
        Ok(None)
    }

    /// Проверить и установить скачанный архив как ожидающую сборку.
    pub fn install(&self, manifest: &Manifest, data: &[u8]) -> Result<CheckResult, OtaError> {
        if data.len() as u64 != manifest.size {
            return Err(OtaError::SizeMismatch { expected: manifest.size, got: data.len() as u64 });
        }
        if !sha256_hex(data).eq_ignore_ascii_case(&manifest.sha256) {
            return Err(OtaError::HashMismatch);
        }
        fs::create_dir_all(&self.root)?;
        let tmp = self.root.join(format!("{}.part", manifest.version));
        let dest = self.root.join(&manifest.version);
        let _ = fs::remove_dir_all(&tmp);
        let unpacked = unpack_tar_gz(data, &tmp).and_then(|_| {
            if tmp.join("index.html").is_file() { Ok(()) } else { Err(OtaError::NoIndex) }
        });
        if let Err(e) = unpacked {
            let _ = fs::remove_dir_all(&tmp);
            return Err(e);
        }
        let _ = fs::remove_dir_all(&dest);
        fs::rename(&tmp, &dest)?;
        self.lock().pending = Some(manifest.version.clone());
        self.save();
        self.cleanup();
        Ok(CheckResult::Ready { version: manifest.version.clone() })
    }

    /// Перейти на скачанную сборку сразу (интерфейс после этого перезагружается).
    pub fn apply_now(&self) -> bool {
        let applied = {
            let mut s = self.lock();
            match s.pending.take() {
                Some(next) => {
                    s.promote(next);
                    true
                }
                None => false,
            }
        };
        if applied {
            self.save();
            self.refresh_active();
        }
        applied
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn refresh_active(&self) {
        let dir = self.lock().current.as_ref().map(|v| self.root.join(v));
        if let Ok(mut a) = self.active.write() {
            *a = dir;
        }
    }

    fn save(&self) {
        let s = self.lock().clone();
        if fs::create_dir_all(&self.root).is_ok() {
            if let Ok(json) = serde_json::to_vec_pretty(&s) {
                let tmp = self.root.join("state.json.part");
                if fs::write(&tmp, json).is_ok() {
                    let _ = fs::rename(&tmp, self.root.join(STATE_FILE));
                }
            }
        }
    }

    /// Удалить старые сборки и недокачанные папки.
    fn cleanup(&self) {
        let keep: Vec<String> = self.lock().kept().into_iter().map(str::to_string).collect();
        if let Ok(list) = fs::read_dir(&self.root) {
            for entry in list.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if entry.path().is_dir() && !keep.contains(&name) {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
    }

    /// Прочитать файл интерфейса из текущей сборки. Путь — как его запрашивает Tauri (`/assets/app.js`).
    pub fn read(&self, key: &str) -> Option<Vec<u8>> {
        let dir = self.active_dir()?;
        let rel = Path::new(key.trim_start_matches('/'));
        if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
            return None;
        }
        fs::read(dir.join(rel)).ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tar_gz(files: &[(&str, &str)]) -> Vec<u8> {
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default()));
        for (name, body) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            builder.append_data(&mut header, name, body.as_bytes()).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap()
    }

    fn manifest(version: &str, data: &[u8]) -> Manifest {
        Manifest { version: version.into(), sha256: sha256_hex(data), size: data.len() as u64, min_shell: None }
    }

    /// Своя временная папка на каждый тест: тесты идут параллельно.
    fn tmp() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let p = std::env::temp_dir().join(format!("kontur-ota-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        p
    }

    #[test]
    fn download_apply_on_next_start_and_confirm() {
        let root = tmp();
        let ota = Ota::open(root.clone(), "100".into());
        assert_eq!(ota.version(), "100");
        let data = tar_gz(&[("index.html", "<h1>new</h1>"), ("assets/app.js", "console.log(1)")]);
        let m = manifest("200", &data);
        assert_eq!(ota.plan(&m, "1.0.0").unwrap(), None);
        assert_eq!(ota.install(&m, &data).unwrap(), CheckResult::Ready { version: "200".into() });
        assert_eq!(ota.version(), "100");                         // пока не перезапустили — старая
        assert_eq!(ota.plan(&m, "1.0.0").unwrap(), Some(CheckResult::Ready { version: "200".into() }));

        let ota = Ota::open(root.clone(), "100".into());         // следующий запуск
        assert_eq!(ota.version(), "200");
        assert_eq!(ota.read("/assets/app.js").as_deref(), Some(&b"console.log(1)"[..]));
        assert_eq!(ota.read("/../state.json"), None);
        ota.confirm();
        assert!(ota.state().confirmed);
        assert_eq!(ota.plan(&m, "1.0.0").unwrap(), Some(CheckResult::UpToDate { version: "200".into() }));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn broken_build_rolls_back_after_two_unconfirmed_starts() {
        let root = tmp();
        let ota = Ota::open(root.clone(), "100".into());
        let good = tar_gz(&[("index.html", "good")]);
        ota.install(&manifest("200", &good), &good).unwrap();
        assert!(ota.apply_now());
        ota.confirm();
        let bad = tar_gz(&[("index.html", "bad")]);
        ota.install(&manifest("300", &bad), &bad).unwrap();
        drop(ota);
        for expected in ["300", "300", "200"] {                  // два запуска без подтверждения, на третий — откат
            let o = Ota::open(root.clone(), "100".into());
            assert_eq!(o.version(), expected);
        }
        let o = Ota::open(root.clone(), "100".into());
        assert_eq!(o.read("/index.html").as_deref(), Some(&b"good"[..]));
        assert!(!root.join("300").exists());                    // сломанная сборка удалена с диска
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn damaged_or_dangerous_archives_are_rejected() {
        let root = tmp();
        let ota = Ota::open(root.clone(), "100".into());
        let data = tar_gz(&[("index.html", "x")]);
        let mut m = manifest("200", &data);
        m.sha256 = "0".repeat(64);
        assert!(matches!(ota.install(&m, &data), Err(OtaError::HashMismatch)));
        let no_index = tar_gz(&[("app.js", "x")]);
        assert!(matches!(ota.install(&manifest("201", &no_index), &no_index), Err(OtaError::NoIndex)));
        assert!(matches!(ota.plan(&manifest("../evil", &data), "1.0.0"), Err(OtaError::BadManifest(_))));
        assert_eq!(ota.version(), "100");
        assert!(ota.state().pending.is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn newer_build_inside_new_apk_wins_and_old_shell_is_told_to_update() {
        let root = tmp();
        let ota = Ota::open(root.clone(), "100".into());
        let data = tar_gz(&[("index.html", "x")]);
        ota.install(&manifest("200", &data), &data).unwrap();
        drop(ota);
        let ota = Ota::open(root.clone(), "300".into());         // поставили новый .apk со сборкой 300
        assert_eq!(ota.version(), "300");
        assert_eq!(ota.active_dir(), None);
        let mut m = manifest("400", &data);
        m.min_shell = Some("1.2.0".into());
        assert_eq!(ota.plan(&m, "1.1.9").unwrap(), Some(CheckResult::NeedsShell { version: "400".into(), min_shell: "1.2.0".into() }));
        assert_eq!(ota.plan(&m, "1.2.0").unwrap(), None);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn archive_made_by_tar_with_dot_slash_paths_unpacks() {
        // так архив делает `tar -czf bundle.tar.gz -C dist .` на сервере: папка «./» и пути «./assets/...»
        let mut builder = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default()));
        let mut dir = tar::Header::new_ustar();
        dir.set_entry_type(tar::EntryType::Directory);
        dir.set_path("./").unwrap();
        dir.set_mode(0o755);
        dir.set_size(0);
        dir.set_cksum();
        builder.append(&dir, std::io::empty()).unwrap();
        for (name, body) in [("./index.html", "<html>"), ("./assets/index-abc.js", "x")] {
            let mut h = tar::Header::new_ustar();
            h.set_path(name).unwrap();
            h.set_size(body.len() as u64);
            h.set_mode(0o644);
            h.set_cksum();
            builder.append(&h, body.as_bytes()).unwrap();
        }
        let data = builder.into_inner().unwrap().finish().unwrap();
        let root = tmp();
        let ota = Ota::open(root.clone(), "100".into());
        ota.install(&manifest("200", &data), &data).unwrap();
        assert!(ota.apply_now());
        assert_eq!(ota.read("/assets/index-abc.js").as_deref(), Some(&b"x"[..]));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn semver_compare() {
        assert_eq!(cmp_semver("1.0.42", "1.1.0"), Ordering::Less);
        assert_eq!(cmp_semver("1.10.0", "1.9.9"), Ordering::Greater);
        assert_eq!(cmp_semver("1.0", "1.0.0"), Ordering::Equal);
    }
}
