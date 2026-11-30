// Архив интерфейса для обновлений мобильного приложения «по воздуху».
// Запуск после `npm run build`:  node scripts/app-bundle.mjs dist out/app-bundle
// Кладёт в out/app-bundle: bundle.tar.gz (вся сборка) и manifest.json (номер сборки, SHA-256, размер, минимальная версия приложения).
// Приложение скачивает манифест, и если номер сборки другой — архив; проверяет размер и SHA-256 и только потом распаковывает.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const [distArg = "dist", outArg = "out/app-bundle"] = process.argv.slice(2);
const dist = resolve(distArg);
const out = resolve(outArg);

const { version } = JSON.parse(readFileSync(join(dist, "app-version.json"), "utf8"));
if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new Error(`неверный номер сборки: ${version}`);
// с какой версии приложения (оболочки) работает этот интерфейс: поднимается, когда интерфейсу нужно новое от приложения
const { min_shell } = JSON.parse(readFileSync(resolve("app-shell.json"), "utf8"));

mkdirSync(out, { recursive: true });
const archive = join(out, "bundle.tar.gz");
// пути относительные: GNU tar на Windows принимает «C:» за адрес удалённого компьютера
execFileSync("tar", ["-czf", "bundle.tar.gz", "-C", relative(out, dist).split(sep).join("/"), "."], { cwd: out, stdio: "inherit" });

const data = readFileSync(archive);
const manifest = { version, sha256: createHash("sha256").update(data).digest("hex"), size: statSync(archive).size, min_shell };
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
console.log(`app-bundle: ${version}, ${(manifest.size / 1024).toFixed(0)} КБ`);
