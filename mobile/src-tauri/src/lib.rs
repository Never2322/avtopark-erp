//! Мобильное приложение «Контур».
//!
//! Интерфейс — собранный сайт (исходники `frontend/`), вшитый в приложение и обновляемый по воздуху (модуль `ota`).
//! С сервером интерфейс общается только через API; адрес сервера приложение сообщает странице через `window.__KONTUR__`.
//! Уведомления — Firebase (модуль tauri-plugin-notifications): FCM-токен телефона интерфейс отправляет серверу.

mod assets;
pub mod ota;

use std::sync::Arc;

use tauri::{Manager, State};

use crate::ota::{CheckResult, Manifest, Ota};

/// Адрес сервера. Задаётся при сборке (переменная KONTUR_SERVER в GitHub Actions), иначе — основной сервер.
pub const SERVER: &str = match option_env!("KONTUR_SERVER") {
    Some(url) => url,
    None => "https://avtopark-erp.duckdns.org",
};
/// Версия самого приложения (оболочки).
pub const SHELL: &str = env!("CARGO_PKG_VERSION");

#[derive(serde::Serialize)]
struct OtaStatus {
    version: String,
    bundled: String,
    pending: Option<String>,
    shell: &'static str,
}

fn ota_of(app: &tauri::AppHandle) -> Result<Arc<Ota>, String> {
    app.try_state::<Arc<Ota>>().map(|s| s.inner().clone()).ok_or_else(|| "обновления по воздуху недоступны".to_string())
}

/// Какая сборка интерфейса сейчас и есть ли скачанная.
#[tauri::command]
fn ota_status(app: tauri::AppHandle) -> Result<OtaStatus, String> {
    let ota = ota_of(&app)?;
    let state = ota.state();
    Ok(OtaStatus { version: ota.version(), bundled: ota.bundled().to_string(), pending: state.pending, shell: SHELL })
}

/// Интерфейс загрузился: текущая сборка рабочая (без этого через два запуска будет откат).
#[tauri::command]
fn ota_confirm(ota: State<'_, Arc<Ota>>) {
    ota.confirm();
}

/// Проверить сервер и, если там новая сборка, скачать её. Применится при следующем запуске или по `ota_apply`.
#[tauri::command]
async fn ota_check(app: tauri::AppHandle) -> Result<CheckResult, String> {
    let ota = ota_of(&app)?;
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| e.to_string())?;
    let manifest: Manifest = client
        .get(format!("{SERVER}/app-bundle/manifest.json"))
        .header("Cache-Control", "no-cache")
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("сервер обновлений недоступен: {e}"))?
        .json()
        .await
        .map_err(|e| format!("неверное описание обновления: {e}"))?;
    if let Some(done) = ota.plan(&manifest, SHELL).map_err(|e| e.to_string())? {
        return Ok(done);
    }
    let bytes = client
        .get(format!("{SERVER}/app-bundle/bundle.tar.gz"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("не удалось скачать обновление: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("обновление скачалось не полностью: {e}"))?;
    // распаковка — работа с диском: не в потоке, который обслуживает интерфейс
    tauri::async_runtime::spawn_blocking(move || ota.install(&manifest, &bytes))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}

/// Перейти на скачанную сборку сейчас. Интерфейс после ответа перезагружает страницу.
#[tauri::command]
fn ota_apply(ota: State<'_, Arc<Ota>>) -> bool {
    ota.apply_now()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut context = tauri::generate_context!();
    // вшитую сборку забираем из контекста и ставим поверх неё источник со скачанными обновлениями
    let bundled = context.set_assets(Box::new(assets::NoAssets));
    context.set_assets(Box::new(assets::OtaAssets::new(bundled)));

    // Сайт узнаёт, что он внутри приложения, и куда обращаться за данными.
    let bootstrap = tauri::plugin::Builder::<tauri::Wry>::new("kontur-bootstrap")
        .js_init_script(format!(
            "Object.defineProperty(window,'__KONTUR__',{{value:Object.freeze({{server:{SERVER:?},shell:{SHELL:?}}})}});"
        ))
        .build();

    let builder = tauri::Builder::default().plugin(bootstrap);
    #[cfg(target_os = "android")]
    let builder = builder.plugin(tauri_plugin_notifications::init());
    builder
        .invoke_handler(tauri::generate_handler![ota_status, ota_confirm, ota_check, ota_apply])
        .setup(|app| {
            if app.try_state::<Arc<Ota>>().is_none() {
                log::warn!("обновления по воздуху не запущены");
            }
            Ok(())
        })
        .run(context)
        .expect("не удалось запустить приложение");
}
