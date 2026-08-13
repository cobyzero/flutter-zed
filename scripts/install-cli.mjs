#!/usr/bin/env node

// Instala el comando corto `flutter-zed` en ~/.local/bin, apuntando al
// generador de perfiles. Después de esto, el usuario final solo ejecuta
// `flutter-zed` dentro de cualquier proyecto Flutter:
//
//   node scripts/install-cli.mjs
//   cd /ruta/al/proyecto && flutter-zed

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";

const here = dirname(fileURLToPath(import.meta.url));
const scriptPath = join(here, "generate-zed-flutter-debug.mjs");
const binDir = join(homedir(), ".local", "bin");
const linkPath = join(binDir, "flutter-zed");

mkdirSync(binDir, { recursive: true });

const nodePath = process.execPath;
const wrapper = `#!/bin/sh\nexec "${nodePath}" "${scriptPath}" "$@"\n`;

writeFileSync(linkPath, wrapper);
chmodSync(linkPath, 0o755);

console.log(`Instalado: ${linkPath}`);
console.log("");
console.log("Uso, desde la raiz de cualquier proyecto Flutter:");
console.log("");
console.log("  flutter-zed");
console.log("");
console.log("Detecta dispositivos y FVM automaticamente y genera .zed/debug.json y .zed/tasks.json.");
console.log("");
console.log(`Si "${binDir}" no esta en tu PATH, agrega:`);
console.log("");
console.log('  export PATH="$HOME/.local/bin:$PATH"');
