//! Extensión complemento de Flutter para Zed.
//!
//! No reemplaza la extensión Dart: el lenguaje, el LSP y el adaptador DAP
//! (`dart debug_adapter` / `flutter debug_adapter`) los provee la extensión
//! oficial "Dart". Esta extensión aporta el "pegamento" que falta:
//!
//! - Un **locator de debug** (`[debug_locators.flutter]`) que convierte las
//!   tareas de Flutter (`flutter run`, `flutter test`, ...) en escenarios de
//!   depuración dirigidos al adaptador `Dart`, de modo que "debuggear la tarea"
//!   desde el menú de tasks arranca una sesión DAP y los breakpoints funcionan.
//! - Un puente con el **modal nativo de nueva sesión de debug** de Zed
//!   (`dap_config_to_scenario`), que traduce la configuración genérica del
//!   modal (programa, args, cwd, env) a un escenario del adaptador Dart.
//!
//! El adaptador DAP en sí (`get_dap_binary`) lo maneja la extensión Dart; esta
//! extensión nunca lo implementa para no duplicarlo.

use zed_extension_api::serde_json::{self, json};
use zed_extension_api::{
    self as zed, DebugConfig, DebugRequest, DebugScenario, Result, TaskTemplate,
};

/// Extrae el subcomando y los argumentos de una tarea de Flutter.
///
/// Acepta tanto `flutter run -d chrome` (`command = "flutter"`, args sin el
/// binario) como `fvm flutter run -d chrome` (`command = "fvm"`, args con
/// `"flutter"` como primer elemento). Devuelve `None` si la tarea no es de
/// Flutter, para no interferir con los locators de otras extensiones.
fn flutter_subcommand<'a>(command: &str, args: &'a [String]) -> Option<(&'a str, &'a [String])> {
    let is_flutter = command.ends_with("flutter") || command.ends_with("flutter.bat");
    let is_fvm = command.ends_with("fvm") || command.ends_with("fvm.bat");
    if !is_flutter && !is_fvm {
        return None;
    }

    let args_after_binary = if args.first().map(String::as_str) == Some("flutter") {
        &args[1..]
    } else {
        args
    };

    let subcommand = args_after_binary.first()?;
    Some((subcommand, &args_after_binary[1..]))
}

/// Busca `-d <device>` o `--device-id <device>` / `--device-id=<device>` en los
/// argumentos de la tarea.
fn device_id_from_args(args: &[String]) -> Option<String> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if let Some(id) = arg.strip_prefix("--device-id=") {
            if !id.is_empty() {
                return Some(id.to_string());
            }
        } else if arg == "-d" || arg == "--device-id" {
            if let Some(id) = iter.next().filter(|id| !id.is_empty()) {
                return Some(id.clone());
            }
        }
    }
    None
}

/// Busca el primer argumento que parece el entrypoint de Dart (`.dart`).
fn program_from_args(args: &[String]) -> Option<String> {
    args.iter().find(|arg| arg.ends_with(".dart")).cloned()
}

fn flutter_mode_from_args(args: &[String]) -> &'static str {
    if args.iter().any(|arg| arg == "--release") {
        "release"
    } else if args.iter().any(|arg| arg == "--profile") {
        "profile"
    } else {
        "debug"
    }
}

struct FlutterExtension;

impl zed::Extension for FlutterExtension {
    fn new() -> Self {
        Self
    }

    /// Convierte una tarea de Flutter en un escenario de depuración para el
    /// adaptador `Dart` de la extensión Dart.
    ///
    /// El escenario se devuelve directamente (sin `build`): `flutter run` no
    /// produce un artefacto que localizar, así que `run_dap_locator` no se
    /// ejecuta (ver la doc de `Extension::dap_locator_create_scenario`).
    fn dap_locator_create_scenario(
        &mut self,
        _locator_name: String,
        task: TaskTemplate,
        resolved_label: String,
        _debug_adapter_name: String,
    ) -> Option<DebugScenario> {
        let (subcommand, args) = flutter_subcommand(&task.command, &task.args)?;

        if !matches!(subcommand, "run" | "test" | "drive") {
            return None;
        }

        let program = program_from_args(args).unwrap_or_else(|| "lib/main.dart".to_string());
        let flutter_mode = flutter_mode_from_args(args);

        let mut config = json!({
            "type": "flutter",
            "request": "launch",
            "program": program,
            "cwd": task.cwd.unwrap_or_else(|| "$ZED_WORKTREE_ROOT".to_string()),
            "flutterMode": flutter_mode,
            "stopOnEntry": false,
        });

        // Solo fijamos el dispositivo si la tarea lo trae explícitamente
        // (`flutter run -d <device>`); si no, el DAP de Flutter elige
        // automáticamente. El adaptador Dart reenvía `deviceId` vía
        // `toolArgs` (`flutter run -d <id>`).
        if let Some(device_id) = device_id_from_args(args) {
            config["deviceId"] = json!(device_id);
        }

        Some(DebugScenario {
            label: resolved_label,
            adapter: "Dart".to_string(),
            build: None,
            config: config.to_string(),
            tcp_connection: None,
        })
    }

    /// Puente con el modal nativo "nueva sesión de debug" de Zed.
    ///
    /// Si Zed invoca este hook para la extensión, traduce la configuración
    /// genérica del modal (programa, args, cwd, env) a un escenario del
    /// adaptador Dart. Nota: el modal no expone campos específicos de Flutter
    /// (p. ej. `deviceId` o `flutterMode`), por eso el proyecto complementa
    /// esta vía con el generador de perfiles (`scripts/`) y el locator.
    fn dap_config_to_scenario(&mut self, config: DebugConfig) -> Result<DebugScenario, String> {
        let DebugConfig {
            label,
            adapter,
            request,
            stop_on_entry,
        } = config;

        let (program, args, envs, cwd) = match request {
            DebugRequest::Launch(launch) => (launch.program, launch.args, launch.envs, launch.cwd),
            DebugRequest::Attach(_) => {
                return Err(
                    "Flutter solo admite sesiones de tipo launch desde el modal de nueva sesión"
                        .to_string(),
                );
            }
        };
        let request = "launch";

        let env = envs
            .into_iter()
            .map(|(key, value)| (key, json!(value)))
            .collect::<serde_json::Map<String, serde_json::Value>>();

        Ok(DebugScenario {
            label,
            adapter,
            build: None,
            config: json!({
                "type": "flutter",
                "request": request,
                "program": program,
                "cwd": cwd.unwrap_or_else(|| "$ZED_WORKTREE_ROOT".to_string()),
                "args": args,
                "env": env,
                "flutterMode": "debug",
                "stopOnEntry": stop_on_entry.unwrap_or(false),
            })
            .to_string(),
            tcp_connection: None,
        })
    }
}

zed::register_extension!(FlutterExtension);
