use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use clap::{Parser, Subcommand};
use pickforge_cli::adapters::{Harness, PackChoice};
use pickforge_cli::evidence::EVIDENCE_SCHEMA_VERSION;
use pickforge_cli::init::{ApplyState, InitRequest};
use pickforge_cli::update;
use pickforge_cli::{
    apply_init, diagnose_with_pack, plan_init, render, resolve_init_pack, Environment,
};
use serde::Serialize;

#[derive(Parser)]
#[command(
    name = "brontes",
    about = "Pickforge integration and evidence CLI for Linux x86_64 and macOS arm64",
    after_help = "Packs: flutter (Dart MCP + Flutter workflow), android (Google Android CLI + workflow),\n       nextjs (Next.js 16+ runtime MCP + workflow), react (React 19 JSX source map + Unslop),\n       react-native (React Native mobile + Unslop), base (framework-neutral receipt and evidence).\nHarnesses: Claude Code, Codex and Pi (pi-mcp-adapter required for MCP packs).\nThe separate pickforge-lab is Linux-only; macOS has no lab support.\nSee https://github.com/pickforge/brontes#support-matrix",
    version,
    disable_help_subcommand = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Check project requirements without changing files.
    Doctor {
        /// Project directory (defaults to the current directory).
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        /// Choose a pack instead of detecting it from the project.
        #[arg(long, value_name = "PACK", value_parser = ["flutter", "android", "nextjs", "react", "react-native", "base"])]
        pack: Option<String>,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Record one completed evidence run.
    Evidence {
        #[command(subcommand)]
        command: EvidenceCommand,
    },
    /// Plan or apply a Pickforge integration (Flutter, Android, Next.js 16+, React, React Native, or base) for the selected harnesses.
    Init {
        /// Project directory (defaults to the current directory).
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        /// Choose a pack instead of detecting it from the project.
        #[arg(long, value_name = "PACK", value_parser = ["flutter", "android", "nextjs", "react", "react-native", "base"])]
        pack: Option<String>,
        /// Configure this harness. Repeat for additional harnesses.
        #[arg(long, value_name = "HARNESS", value_parser = ["claude-code", "codex", "pi"])]
        harness: Vec<String>,
        /// Preview planned edits without writing files.
        #[arg(long)]
        dry_run: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Remove standalone commands and binaries. Keep data and agent settings.
    Uninstall {
        /// List what would be removed.
        #[arg(long)]
        dry_run: bool,
        #[arg(long)]
        json: bool,
    },
    /// Check for or install the latest signed release.
    Update {
        /// Report whether a newer release exists without installing.
        #[arg(long)]
        check: bool,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand)]
enum EvidenceCommand {
    /// Validate and store a completed evidence document.
    Record {
        /// Project directory (defaults to the current directory).
        #[arg(long, value_name = "PATH")]
        project_dir: Option<PathBuf>,
        /// Evidence JSON input file, or "-" for stdin.
        #[arg(long, value_name = "PATH", default_value = "-")]
        input: String,
        /// Emit machine-readable JSON.
        #[arg(long)]
        json: bool,
    },
    /// Internal pre-flight check for a text artifact using the recorder's exact safety and redaction rules.
    #[command(hide = true)]
    CheckArtifact {
        #[arg(long, value_name = "ORIGIN")]
        origin: String,
        #[arg(long, value_name = "PATH")]
        path: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitOutput<'a> {
    plan: &'a pickforge_cli::InitPlanReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome: Option<&'a pickforge_cli::ApplyReport>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorOutput<'a> {
    schema_version: u32,
    error: &'a str,
}

fn json_line<T: Serialize>(value: &T) -> String {
    let mut output = serde_json::to_string_pretty(value).expect("CLI reports serialize");
    output.push('\n');
    output
}

fn resolve_project_dir(project_dir: Option<PathBuf>) -> PathBuf {
    project_dir
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_else(|| PathBuf::from("."))
}

fn run_doctor_command(project_dir: Option<PathBuf>, pack: Option<String>, json: bool) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let pack = pack.map(|value| value.parse::<PackChoice>().expect("clap validated pack"));
    let report = diagnose_with_pack(&project_dir, &Environment::from_process(), pack);
    print!(
        "{}",
        if json {
            render::render_json(&report)
        } else {
            render::render_text(&report)
        }
    );
    if report.ready {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn read_evidence_input(input: &str) -> Result<Vec<u8>, pickforge_cli::EvidenceError> {
    if input == "-" {
        return pickforge_cli::evidence::read_bounded(io::stdin().lock());
    }
    let io_err = |error: io::Error| {
        pickforge_cli::EvidenceError::Io(format!(
            "could not read evidence input file {input}: {error}; verify or fix `--input`"
        ))
    };
    let file = File::open(input).map_err(io_err)?;
    pickforge_cli::evidence::read_bounded(file).map_err(|error| {
        pickforge_cli::EvidenceError::Io(format!(
            "could not read evidence input file {input}: {error}; verify or fix `--input`"
        ))
    })
}

fn run_evidence_record_command(project_dir: Option<PathBuf>, input: &str, json: bool) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let outcome = read_evidence_input(input).and_then(|bytes| {
        pickforge_cli::record(&project_dir, &Environment::from_process(), &bytes)
    });
    match outcome {
        Ok(result) => {
            if json {
                print!("{}", json_line(&result));
            } else {
                let kind = if result.run_id.contains("-flutter") {
                    "Flutter evidence"
                } else if result.run_id.contains("-android") {
                    "Android evidence"
                } else {
                    "evidence"
                };
                println!("recorded {kind} run {}", result.run_id);
                println!("evidence: {}", render::terminal_safe(&result.evidence_path));
                println!("report: {}", render::terminal_safe(&result.report_path));
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let message = error.to_string();
            if json {
                print!(
                    "{}",
                    json_line(&ErrorOutput {
                        schema_version: EVIDENCE_SCHEMA_VERSION,
                        error: &message
                    })
                );
            } else {
                eprintln!(
                    "pickforge evidence record failed: {}",
                    render::terminal_safe(&message)
                );
            }
            ExitCode::FAILURE
        }
    }
}

fn run_evidence_check_artifact_command(
    origin: &str,
    path: &std::path::Path,
    json: bool,
) -> ExitCode {
    match pickforge_cli::evidence::check_text_artifact(path, origin) {
        Ok(report) => {
            if json {
                print!("{}", json_line(&report));
            } else if report.ok {
                println!(
                    "ok redactedBytes={}",
                    report.redacted_bytes.unwrap_or_default()
                );
            } else {
                eprintln!(
                    "artifact rejected: {}",
                    render::terminal_safe(report.reason.as_deref().unwrap_or("unavailable"))
                );
            }
            if report.ok {
                ExitCode::SUCCESS
            } else {
                ExitCode::FAILURE
            }
        }
        Err(error) => {
            let message = error.to_string();
            if json {
                print!(
                    "{}",
                    json_line(&ErrorOutput {
                        schema_version: EVIDENCE_SCHEMA_VERSION,
                        error: &message
                    })
                );
            } else {
                eprintln!(
                    "pickforge evidence check-artifact failed: {}",
                    render::terminal_safe(&message)
                );
            }
            ExitCode::FAILURE
        }
    }
}

fn print_init_error(message: &str, json: bool) -> ExitCode {
    if json {
        print!(
            "{}",
            json_line(&ErrorOutput {
                schema_version: 1,
                error: message,
            })
        );
    } else {
        println!("pickforge init failed: {}", render::terminal_safe(message));
    }
    ExitCode::FAILURE
}

fn run_init_command(
    project_dir: Option<PathBuf>,
    pack: Option<String>,
    harness: Vec<String>,
    dry_run: bool,
    json: bool,
) -> ExitCode {
    let project_dir = resolve_project_dir(project_dir);
    let explicit_pack = pack.map(|value| value.parse::<PackChoice>().expect("clap validated pack"));
    let resolved_pack = match resolve_init_pack(&project_dir, explicit_pack) {
        Ok(pack) => pack,
        Err(error) => return print_init_error(&error.to_string(), json),
    };
    let mut request = InitRequest::new(project_dir);
    request.pack = resolved_pack;
    if !harness.is_empty() {
        request.harnesses = harness
            .iter()
            .map(|value| value.parse::<Harness>().expect("clap validated harness"))
            .collect();
    }
    let plan = match plan_init(&request, &Environment::from_process()) {
        Ok(plan) => plan,
        Err(error) => return print_init_error(&error.to_string(), json),
    };
    if dry_run {
        if json {
            print!(
                "{}",
                json_line(&InitOutput {
                    plan: &plan.report,
                    outcome: None
                })
            );
        } else {
            println!(
                "{}dry run: no files written",
                render::render_init_plan(&plan.report)
            );
        }
        return ExitCode::SUCCESS;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
        .to_string();
    let outcome = apply_init(&plan, &stamp);
    if json {
        print!(
            "{}",
            json_line(&InitOutput {
                plan: &plan.report,
                outcome: Some(&outcome)
            })
        );
    } else {
        print!(
            "{}{}",
            render::render_init_plan(&plan.report),
            render::render_init_outcome(&outcome)
        );
    }
    if matches!(outcome.outcome, ApplyState::Success | ApplyState::NoOp) {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

fn is_legacy_invocation(arg0: Option<&std::ffi::OsStr>) -> bool {
    arg0.and_then(|value| Path::new(value).file_name())
        .and_then(|name| name.to_str())
        .is_some_and(|name| {
            let lower = name.to_ascii_lowercase();
            lower == "pickforge" || lower == "pickforge.exe"
        })
}

fn maybe_show_first_launch(command: &Command) {
    if is_legacy_invocation(std::env::args_os().next().as_deref()) {
        return;
    }
    let interactive_cmd = matches!(
        command,
        Command::Doctor { json: false, .. }
            | Command::Init { json: false, .. }
            | Command::Update { json: false, .. }
    );
    if !interactive_cmd {
        return;
    }
    let env = pickforge_cli_ui::TerminalEnv::detect_stderr(pickforge_cli_ui::ColorChoice::Auto);
    if pickforge_cli_ui::should_show_first_launch(
        pickforge_cli_ui::Product::Brontes,
        pickforge_cli_ui::InvocationKind::InteractiveCommand,
        env,
        None,
    ) {
        let sig =
            pickforge_cli_ui::render_signature(pickforge_cli_ui::Product::Brontes, None, env, 0);
        if !sig.is_empty() {
            eprintln!("{sig}");
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    maybe_show_first_launch(&cli.command);
    let notice = matches!(
        &cli.command,
        Command::Init {
            json: false,
            dry_run: false,
            ..
        } | Command::Evidence {
            command: EvidenceCommand::Record { json: false, .. }
        }
    );
    let result = match cli.command {
        Command::Doctor {
            project_dir,
            pack,
            json,
        } => run_doctor_command(project_dir, pack, json),
        Command::Evidence { command } => match command {
            EvidenceCommand::Record {
                project_dir,
                input,
                json,
            } => run_evidence_record_command(project_dir, &input, json),
            EvidenceCommand::CheckArtifact { origin, path, json } => {
                run_evidence_check_artifact_command(&origin, &path, json)
            }
        },
        Command::Init {
            project_dir,
            pack,
            harness,
            dry_run,
            json,
        } => run_init_command(project_dir, pack, harness, dry_run, json),
        Command::Update { check, json } => lifecycle("update", check.then_some("--check"), json),
        Command::Uninstall { dry_run, json } => {
            lifecycle("uninstall", dry_run.then_some("--dry-run"), json)
        }
    };
    if notice && result == ExitCode::SUCCESS {
        update::after_command(&Environment::from_process());
    }
    result
}

fn lifecycle(command: &str, preview: Option<&str>, json: bool) -> ExitCode {
    let fail = |message: &str| print_update_error(command, message, json);
    let exe = match std::env::current_exe().and_then(std::fs::canonicalize) {
        Ok(path) => path,
        Err(err) => return fail(&format!("could not locate current executable: {err}")),
    };
    if let Some(root) = update::bundle_root(&exe) {
        let mut args = vec![command];
        args.extend(preview);
        if json {
            args.push("--json");
        }
        return match update::delegate_to_lab(root, &args) {
            Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
            Err(err) => fail(&err.to_string()),
        };
    }
    let legacy = exe.ends_with("lib/brontes/bin/brontes")
        || (!update::is_single_install(&exe)
            && ["brontes-lab", "pickforge-lab"]
                .iter()
                .any(|name| exe.with_file_name(name).symlink_metadata().is_ok()));
    match (command, legacy, preview) {
        ("uninstall", true, _) => {
            fail("Only a standalone Brontes installation can remove itself. Nothing was removed.")
        }
        ("uninstall", false, _) => uninstall_single(&exe, preview.is_some(), json),
        ("update", true, None) => fail(update::MIGRATION),
        _ => update_single(&exe, preview.is_some(), json, legacy),
    }
}

fn uninstall_single(exe: &Path, preview: bool, json: bool) -> ExitCode {
    let paths = match update::uninstall_single(exe, preview) {
        Ok(paths) => paths,
        Err(err) => return print_update_error("uninstall", &err.to_string(), json),
    };
    let kept: Vec<_> = ["brontes.prev", ".pickforge-update.lock"]
        .map(|name| exe.with_file_name(name))
        .into_iter()
        .filter(|path| path.symlink_metadata().is_ok())
        .collect();
    if json {
        print!(
            "{}",
            json_line(&serde_json::json!({
                "ok": true, "status": if preview { "planned" } else { "uninstalled" }, "paths": paths, "kept": kept, "errors": []
            }))
        );
    } else {
        for path in paths {
            println!(
                "{} {}",
                if preview { "Would remove" } else { "Removed" },
                render::terminal_safe(&path.to_string_lossy())
            );
        }
        for path in kept {
            println!("Keeping {}", render::terminal_safe(&path.to_string_lossy()));
        }
        println!("Data and agent settings are preserved.");
    }
    ExitCode::SUCCESS
}

fn update_single(exe: &Path, preview: bool, json: bool, legacy: bool) -> ExitCode {
    let version = env!("CARGO_PKG_VERSION");
    let fetcher = update::CurlFetcher::new(version);
    let cfg = update::StandaloneUpdateConfig {
        current_version: version,
        target_exe: exe,
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        public_key: update::UPDATE_PUBLIC_KEY,
        check_only: preview,
    };
    match update::run_standalone_update(&fetcher, &cfg) {
        Ok(result) if legacy => {
            if json {
                let mut data = serde_json::json!(result);
                data["migration"] = update::MIGRATION.into();
                print!("{}", json_line(&data));
            } else {
                match result {
                    update::UpdateResult::Available { current, latest } => {
                        println!("Brontes {latest} is available (this is {current}).")
                    }
                    _ => print!("{}", update::format_update_text(&result)),
                }
                println!("{}", update::MIGRATION);
            }
            ExitCode::SUCCESS
        }
        Ok(result) => {
            if json {
                print!("{}", json_line(&result));
            } else {
                print!("{}", update::format_update_text(&result));
            }
            ExitCode::SUCCESS
        }
        Err(err) => print_update_error("update", &err.to_string(), json),
    }
}

fn print_update_error(command: &str, message: &str, json: bool) -> ExitCode {
    if json {
        print!(
            "{}",
            json_line(&ErrorOutput {
                schema_version: 1,
                error: message,
            })
        );
    } else {
        eprintln!(
            "brontes {command} failed: {}",
            render::terminal_safe(message)
        );
    }
    ExitCode::FAILURE
}
