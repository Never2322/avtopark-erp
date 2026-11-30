// На компьютере (для проверки) — то же приложение в окне. На телефоне точка входа — run() в lib.rs.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    kontur_lib::run()
}
