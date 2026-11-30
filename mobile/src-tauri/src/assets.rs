//! Источник файлов интерфейса для Tauri: сначала текущая скачанная сборка (если есть), иначе вшитая в приложение.
//! Хранилище обновлений открывается в `setup`, когда уже известна папка данных приложения.

use std::borrow::Cow;
use std::sync::{Arc, OnceLock};

use tauri::utils::assets::{AssetKey, AssetsIter, CspHash};
use tauri::{App, Assets, Manager, Runtime};

use crate::ota::Ota;

/// Файл во вшитой сборке с её номером (его кладёт сборщик сайта, см. frontend/vite.config.ts).
const VERSION_FILE: &str = "/app-version.json";

/// Пустой источник: нужен на миг, чтобы забрать вшитую сборку из контекста Tauri.
pub struct NoAssets;

impl<R: Runtime> Assets<R> for NoAssets {
    fn get(&self, _key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        None
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        Box::new(std::iter::empty())
    }

    fn csp_hashes(&self, _html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        Box::new(std::iter::empty())
    }
}

pub struct OtaAssets<R: Runtime> {
    bundled: Box<dyn Assets<R>>,
    ota: Arc<OnceLock<Arc<Ota>>>,
}

impl<R: Runtime> OtaAssets<R> {
    pub fn new(bundled: Box<dyn Assets<R>>) -> Self {
        Self { bundled, ota: Arc::new(OnceLock::new()) }
    }

    fn bundled_version(&self) -> String {
        self.bundled
            .get(&AssetKey::from(VERSION_FILE))
            .and_then(|raw| serde_json::from_slice::<serde_json::Value>(&raw).ok())
            .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(str::to_string))
            .unwrap_or_else(|| "0".to_string())
    }
}

impl<R: Runtime> Assets<R> for OtaAssets<R> {
    fn setup(&self, app: &App<R>) {
        let root = match app.path().app_data_dir() {
            Ok(dir) => dir.join("ota"),
            Err(e) => {
                log::error!("нет папки данных приложения, обновления по воздуху выключены: {e}");
                return;
            }
        };
        let ota = Arc::new(Ota::open(root, self.bundled_version()));
        log::info!("интерфейс: сборка {} (вшита {})", ota.version(), ota.bundled());
        app.manage(ota.clone());
        let _ = self.ota.set(ota);
    }

    fn get(&self, key: &AssetKey) -> Option<Cow<'_, [u8]>> {
        if let Some(ota) = self.ota.get() {
            if ota.active_dir().is_some() {
                // в скачанной сборке файлы только свои: вшитые от другой сборки не подмешиваем
                return ota.read(key.as_ref()).map(Cow::Owned);
            }
        }
        self.bundled.get(key)
    }

    fn iter(&self) -> Box<AssetsIter<'_>> {
        self.bundled.iter()
    }

    fn csp_hashes(&self, html_path: &AssetKey) -> Box<dyn Iterator<Item = CspHash<'_>> + '_> {
        self.bundled.csp_hashes(html_path)
    }
}
