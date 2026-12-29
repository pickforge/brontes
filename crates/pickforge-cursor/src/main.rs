//! Writes the still images of the Brontes cursor.

use pickforge_cursor::{theme, Material};
use std::path::Path;
use std::process::ExitCode;

const LAB: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../packages/desktop-linux/src/cursor-images.ts"
);
const USAGE: &str =
    "usage: brontes-cursor theme <directory> [--marble]\n       brontes-cursor lab [--check]";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let done = match args[..] {
        ["theme", dir] => theme::write_xcursor(Path::new(dir), Material::Obsidian),
        ["theme", dir, "--marble"] => theme::write_xcursor(Path::new(dir), Material::Marble),
        ["lab"] => std::fs::write(LAB, theme::lab_module()),
        ["lab", "--check"] => match std::fs::read_to_string(LAB) {
            Ok(module) if theme::lab_is_current(&module) => Ok(()),
            Ok(_) => {
                eprintln!(
                    "{LAB} is out of date. Run: cargo run -p pickforge-brontes-cursor -- lab"
                );
                return ExitCode::FAILURE;
            }
            Err(e) => Err(e),
        },
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("brontes-cursor: {e}");
            ExitCode::FAILURE
        }
    }
}
