#!/usr/bin/env node

// Genera `.zed/debug.json` (un perfil de debug por dispositivo) y
// `.zed/tasks.json` (una tarea `Flutter: run · <dispositivo>` por dispositivo)
// a partir de la salida de `flutter devices --machine`.
//
// De este modo, tanto el modal de tareas (`task: spawn`) como el modal de
// nueva sesión de debug (`debugger: start`) muestran una entrada por
// dispositivo conectado: eliges el dispositivo de forma visual.
//
// Uso: node generate-zed-flutter-debug.mjs [/ruta/al/proyecto]
//
// El script detecta automáticamente si el proyecto usa FVM (`.fvmrc` o
// `.fvm/fvm_config.json`) y resuelve el binario correcto (PATH, rutas comunes
// de instalación, Homebrew). Flags opcionales:
//   --fvm                 fuerza el uso de FVM
//   --no-fvm              fuerza el uso de `flutter` directo
//   --flutter-path=<ruta> usa un binario concreto (flutter o fvm)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const useFvmFlag = args.includes("--fvm");
const noFvmFlag = args.includes("--no-fvm");
const flutterPathArg = args.find((arg) => arg.startsWith("--flutter-path="));
const explicitBinaryPath = flutterPathArg?.slice("--flutter-path=".length);
const projectArg = args.find((arg) => !arg.startsWith("-")) ?? process.cwd();
const projectRoot = resolve(projectArg);
const zedDir = join(projectRoot, ".zed");
const debugPath = join(zedDir, "debug.json");
const tasksPath = join(zedDir, "tasks.json");

// --- Detección del binario y del modo (flutter directo vs FVM) ---------------
const flutterBinary = resolveFlutterBinary();
const fvmBinary = resolveBinary("fvm", fvmCandidates());

const projectUsesFvm =
  existsSync(join(projectRoot, ".fvmrc")) ||
  existsSync(join(projectRoot, ".fvm", "fvm_config.json"));

const useFvm = noFvmFlag ? false : useFvmFlag || projectUsesFvm || (!flutterBinary && fvmBinary !== null);
const binary = useFvm ? fvmBinary : flutterBinary;

if (!binary) {
  console.error(
    "No se encontro el binario de Flutter (ni fvm).\n" +
      "Opciones:\n" +
      "  - Pasa la ruta explicita: --flutter-path=/ruta/a/flutter (o a fvm)\n" +
      "  - Agrega Flutter a tu PATH, p. ej. export PATH=\"$PATH:$HOME/development/flutter/bin\"\n" +
      "  - Instala FVM con: brew install fvm\n",
  );
  process.exit(1);
}

const mode = useFvm ? "FVM (fvm flutter)" : "flutter directo";
console.log(`Proyecto: ${projectRoot}`);
console.log(`Usando ${mode} -> ${binary}`);

// --- Descubrir dispositivos ---------------------------------------------------
const flutterArgs = useFvm
  ? ["flutter", "devices", "--machine"]
  : ["devices", "--machine"];

const result = spawnSync(binary, flutterArgs, {
  cwd: projectRoot,
  encoding: "utf8",
});

if (result.error) {
  console.error(`No se pudo ejecutar ${binary}: ${result.error.message}`);
  process.exit(1);
}

if (result.status !== 0) {
  console.error(result.stderr || result.stdout);
  process.exit(result.status ?? 1);
}

let devices;
try {
  devices = JSON.parse(result.stdout);
} catch (error) {
  console.error("Flutter no devolvio JSON valido desde `flutter devices --machine`.");
  console.error(error.message);
  process.exit(1);
}

if (!Array.isArray(devices) || devices.length === 0) {
  console.error(
    "Flutter no encontro dispositivos disponibles.\n" +
      "Arranca un emulador (flutter emulators --launch <id>) o conecta un dispositivo; " +
      "macOS y Chrome suelen estar siempre disponibles.",
  );
  process.exit(1);
}

// ---------------------------------------------------------------------------
// debug.json: un perfil de debug por dispositivo (los maneja el adaptador Dart)
// ---------------------------------------------------------------------------
const generatedDebugLabels = new Set(devices.map((device) => debugLabel(device)));
const existingDebug = readExistingJsonArray(debugPath).filter(
  (entry) => !generatedDebugLabels.has(entry?.label),
);

const generatedDebug = devices.map((device) => ({
  label: debugLabel(device),
  adapter: "Dart",
  type: "flutter",
  request: "launch",
  program: "$ZED_WORKTREE_ROOT/lib/main.dart",
  cwd: "$ZED_WORKTREE_ROOT",
  ...(useFvm ? { useFvm: true } : {}),
  flutterMode: "debug",
  deviceId: device.id,
  stopOnEntry: false,
}));

mkdirSync(dirname(debugPath), { recursive: true });
writeFileSync(debugPath, `${JSON.stringify([...existingDebug, ...generatedDebug], null, 2)}\n`);

// ---------------------------------------------------------------------------
// tasks.json: tareas base + una tarea `Flutter: run · <dispositivo>` por
// dispositivo. El locator de la extensión convierte estas tareas en sesiones
// de debug con el deviceId correcto (ve src/lib.rs).
// ---------------------------------------------------------------------------
const generatedTasks = [...baseTasks(), ...deviceTasks(devices)];
const generatedTaskLabels = new Set(generatedTasks.map((task) => task.label));
const existingTasks = readExistingJsonArray(tasksPath).filter(
  (task) => !generatedTaskLabels.has(task?.label),
);

mkdirSync(dirname(tasksPath), { recursive: true });
writeFileSync(tasksPath, `${JSON.stringify([...existingTasks, ...generatedTasks], null, 2)}\n`);

console.log(`Escribi ${generatedDebug.length} perfil(es) de debug en ${debugPath}`);
console.log(`Escribi ${generatedTasks.length} tarea(s) en ${tasksPath}`);
for (const device of devices) {
  console.log(`- ${device.name ?? device.id} -> ${device.id}`);
}

// ---------------------------------------------------------------------------

function baseTasks() {
  return [
    task("Flutter: run", ["run"]),
    task("Flutter: test", ["test"]),
    task("Flutter: analyze", ["analyze"]),
    task("Flutter: pub get", ["pub", "get"]),
  ];
}

function deviceTasks(deviceList) {
  return deviceList.map((device) =>
    task(`Flutter: run · ${device.name ?? device.id}`, ["run", "-d", device.id]),
  );
}

function task(label, flutterSubArgs) {
  return {
    label,
    command: useFvm ? "fvm" : "flutter",
    args: useFvm ? ["flutter", ...flutterSubArgs] : flutterSubArgs,
    tags: ["dart"],
    cwd: "$ZED_WORKTREE_ROOT",
    use_new_terminal: true,
    allow_concurrent_runs: false,
  };
}

function debugLabel(device) {
  return `Flutter: Debug ${device.name ?? device.id}`;
}

function readExistingJsonArray(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// --- Resolución del binario -------------------------------------------------

function resolveFlutterBinary() {
  const explicit = explicitBinaryPath && resolve(explicitBinaryPath);
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  return (
    findInPath("flutter") ??
    flutterCandidates().find((candidate) => existsSync(candidate)) ??
    null
  );
}

function flutterCandidates() {
  const home = process.env.HOME ?? "";
  return [
    join(home, "development/flutter/bin/flutter"),
    join(home, "flutter/bin/flutter"),
    join(home, "fvm/default/bin/flutter"),
    "/opt/homebrew/bin/flutter",
    "/usr/local/bin/flutter",
  ];
}

function fvmCandidates() {
  const home = process.env.HOME ?? "";
  return [join(home, "fvm/bin/fvm"), "/opt/homebrew/bin/fvm", "/usr/local/bin/fvm"];
}

function resolveBinary(name, candidates) {
  const explicit = explicitBinaryPath && resolve(explicitBinaryPath);
  if (explicit && existsSync(explicit)) {
    return explicit;
  }
  return findInPath(name) ?? candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function findInPath(name) {
  const pathEnv = process.env.PATH ?? "";
  const isWindows = process.platform === "win32";
  const extensions = isWindows ? [".exe", ".bat", ".cmd", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) {
      continue;
    }
    for (const extension of extensions) {
      const candidate = join(dir, name + extension);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}
