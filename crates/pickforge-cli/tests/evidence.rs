use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::{Duration, UNIX_EPOCH};

use image::{DynamicImage, GenericImageView, ImageBuffer, ImageFormat, Rgb, RgbImage};
use pickforge_cli::adapters::{Harness, IntegrationPack};
use pickforge_cli::evidence::{
    record_at, EvidenceError, EVIDENCE_SCHEMA_VERSION, MAX_EVIDENCE_STEPS,
};
use pickforge_cli::project::{canonical_project_path, derive_project_id};
use pickforge_cli::{apply_init, plan_init, Environment, InitRequest};
use sha2::{Digest, Sha256};
use tempfile::TempDir;

const PUBSPEC: &str = "name: app\ndependencies:\n  flutter:\n    sdk: flutter\n";

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn encode_png(image: RgbImage) -> Vec<u8> {
    let mut bytes = Vec::new();
    DynamicImage::ImageRgb8(image)
        .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
        .unwrap();
    bytes
}

fn solid_png(width: u32, height: u32) -> Vec<u8> {
    encode_png(ImageBuffer::from_pixel(width, height, Rgb([17, 83, 149])))
}

fn noisy_png(width: u32, height: u32, seed: u32) -> Vec<u8> {
    let mut state = seed;
    let mut pixels = vec![0; width as usize * height as usize * 3];
    for byte in &mut pixels {
        state ^= state << 13;
        state ^= state >> 17;
        state ^= state << 5;
        *byte = state as u8;
    }
    encode_png(ImageBuffer::from_raw(width, height, pixels).unwrap())
}

fn fixture() -> (TempDir, PathBuf, Environment, PathBuf) {
    let temp = TempDir::new().unwrap();
    let project = temp.path().join("app");
    std::fs::create_dir(&project).unwrap();
    std::fs::write(project.join("pubspec.yaml"), PUBSPEC).unwrap();
    let state = temp.path().join("state");
    let env = Environment::empty()
        .with_home_dir(temp.path().join("home"))
        .with_var("PICKFORGE_HOME", &state);
    let mut request = InitRequest::new(&project);
    request.pack = IntegrationPack::flutter();
    request.harnesses = vec![Harness::Codex];
    let bin = temp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    let dart = if cfg!(windows) {
        bin.join("dart.EXE")
    } else {
        bin.join("dart")
    };
    std::fs::write(&dart, "fixture").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dart, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let env = env.with_var("PATH", &bin).with_var("PATHEXT", ".EXE");
    let plan = plan_init(&request, &env).unwrap();
    assert!(apply_init(&plan, "fixture").changed);
    (temp, project, env, PathBuf::from(plan.report.state_dir))
}

fn envelope(before: &[(&str, &Path)], after: &[(&str, &Path)]) -> Vec<u8> {
    let artifacts = |items: &[(&str, &Path)]| {
        items.iter().map(|(label, path)| serde_json::json!({"kind":"screenshot","label":label,"source":path})).collect::<Vec<_>>()
    };
    serde_json::to_vec(&serde_json::json!({
        "schemaVersion":EVIDENCE_SCHEMA_VERSION,
        "scenario":"Counter increments",
        "outcome":"passed",
        "before":{"summary":"Counter was zero.","observations":[{"label":"Counter","value":"0"}],"artifacts":artifacts(before)},
        "after":{"summary":"Counter is one.","observations":[{"label":"Counter","value":"1"}],"artifacts":artifacts(after)},
        "sourceChanges":["lib/main.dart","lib/main.dart"],
        "checks":[{"name":"flutter test","status":"passed","summary":"Passed."}],
        "limitations":["Pixel review was manual."]
    })).unwrap()
}

#[test]
fn golden_documents_are_byte_exact_and_aliases_dedupe() {
    let (_temp, project, env, state) = fixture();
    let first = state.parent().unwrap().join("first.any");
    let alias = state.parent().unwrap().join("alias.jpg");
    let source_bytes = solid_png(1, 1);
    std::fs::write(&first, &source_bytes).unwrap();
    std::fs::write(&alias, &source_bytes).unwrap();
    let mut input: serde_json::Value = serde_json::from_slice(&envelope(
        &[("Initial *shot*", &first)],
        &[("Final [shot]", &alias)],
    ))
    .unwrap();
    input["scenario"] = "Counter *increments*".into();
    input["before"]["summary"] = "Counter was **zero**.\nSecond line.".into();
    input["before"]["observations"][0]["label"] = "Counter_[raw]".into();
    input["before"]["observations"][0]["value"] = "0\nstill zero".into();
    let result = record_at(
        &project,
        &env,
        &serde_json::to_vec(&input).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_200),
    )
    .unwrap();
    assert_eq!(result.run_id, "20240101-000000-flutter");
    let json = std::fs::read_to_string(&result.evidence_path).unwrap();
    let value: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(value["schemaVersion"], EVIDENCE_SCHEMA_VERSION);
    assert_eq!(value["createdAt"], "2024-01-01T00:00:00Z");
    assert_eq!(value["sourceChanges"], serde_json::json!(["lib/main.dart"]));
    assert_eq!(
        value["before"]["artifacts"][0]["path"],
        value["after"]["artifacts"][0]["path"]
    );
    let canonical_project = canonical_project_path(&project);
    let project_id = derive_project_id(&canonical_project).unwrap();
    let hash = sha256_hex(&source_bytes);
    let hash_prefix = &hash[..12];
    let artifact_path = format!("artifacts/before-initial-shot-{hash_prefix}.png");
    let artifact = serde_json::json!({
        "kind":"screenshot","label":"Initial *shot*",
        "path":artifact_path.clone(),
        "width":1,"height":1,
        "sha256":hash.clone(),
        "bytes":source_bytes.len(),"mediaType":"image/png"
    });
    assert!(value["before"]["artifacts"][0].get("preview").is_none());
    let mut final_artifact = artifact.clone();
    final_artifact["label"] = "Final [shot]".into();
    // A document without capture details records every capture field as unknown.
    let unknown_capture = serde_json::json!({
        "capturedAt":"unknown","appBuild":"unknown","emulatorVersion":"unknown","systemImage":"unknown",
        "requested":{},
        "observed":{"displayMode":"unknown","foldState":"unknown","posture":"unknown","rotation":"unknown",
            "density":"unknown","fontScale":"unknown","darkMode":"unknown","locale":"unknown"}
    });
    let expected = serde_json::json!({
        "schemaVersion":EVIDENCE_SCHEMA_VERSION,"runId":"20240101-000000-flutter","projectId":project_id,
        "projectPath":canonical_project.to_str().unwrap(),"createdAt":"2024-01-01T00:00:00Z",
        "scenario":"Counter *increments*","outcome":"passed",
        "before":{"summary":"Counter was **zero**.\nSecond line.","capture":unknown_capture.clone(),"observations":[{"label":"Counter_[raw]","value":"0\nstill zero"}],"artifacts":[artifact]},
        "steps":[],
        "after":{"summary":"Counter is one.","capture":unknown_capture,"observations":[{"label":"Counter","value":"1"}],"artifacts":[final_artifact]},
        "sourceChanges":["lib/main.dart"],"checks":[{"name":"flutter test","status":"passed","summary":"Passed."}],
        "limitations":["Pixel review was manual."]
    });
    assert_eq!(
        json,
        format!("{}\n", serde_json::to_string_pretty(&expected).unwrap())
    );
    let artifact_dir = Path::new(&result.evidence_path)
        .parent()
        .unwrap()
        .join("artifacts");
    assert_eq!(std::fs::read_dir(artifact_dir).unwrap().count(), 1);
    let report = std::fs::read_to_string(&result.report_path).unwrap();
    let expected_report = format!("# Flutter evidence: Counter \\*increments\\*\n\n**Outcome:** passed\n\n## Before\n\nCounter was \\*\\*zero\\*\\*. Second line.\n\n- **Counter\\_\\[raw\\]:** 0 still zero\n\n## After\n\nCounter is one.\n\n- **Counter:** 1\n\n## Source changes\n\n- lib/main.dart\n\n## Checks\n\n- **flutter test** (Passed): Passed.\n\n## Artifacts\n\n- [Initial \\*shot\\*]({artifact_path}) (1x1, {} bytes, `{hash}`)\n- [Final \\[shot\\]]({artifact_path}) (1x1, {} bytes, `{hash}`)\n\n## Limitations\n\n- Pixel review was manual.\n", source_bytes.len(), source_bytes.len());
    assert_eq!(report, expected_report);
}

#[test]
fn records_steps_in_order_with_deduplicated_artifacts_and_check_references() {
    let (_temp, project, env, state) = fixture();
    let source = state.parent().unwrap().join("clicked.png");
    let alias = state.parent().unwrap().join("clicked-alias.png");
    let source_bytes = solid_png(2000, 1000);
    std::fs::write(&source, &source_bytes).unwrap();
    std::fs::write(&alias, &source_bytes).unwrap();
    let mut input: serde_json::Value = serde_json::from_slice(&envelope(&[], &[])).unwrap();
    input["steps"] = serde_json::json!([
        {
            "label":"Clicks complete",
            "summary":"Counter reached two with the old theme.",
            "observations":[{"label":"Counter","value":"2"}],
            "artifacts":[{"kind":"screenshot","label":"Clicked frame","source":source}]
        },
        {
            "label":"Hot reload complete",
            "summary":"The new theme appeared without resetting the counter.",
            "observations":[{"label":"Theme","value":"teal"}],
            "artifacts":[{"kind":"screenshot","label":"Reloaded frame","source":alias}]
        }
    ]);
    input["checks"] = serde_json::json!([{
        "name":"desktop click",
        "status":"passed",
        "summary":"Counter advanced to two.",
        "step":"Clicks complete"
    }]);

    let result = record_at(
        &project,
        &env,
        &serde_json::to_vec(&input).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap();
    let document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&result.evidence_path).unwrap()).unwrap();
    assert_eq!(document["steps"][0]["label"], "Clicks complete");
    assert_eq!(document["steps"][1]["label"], "Hot reload complete");
    assert_eq!(document["checks"][0]["step"], "Clicks complete");
    assert_eq!(
        document["steps"][0]["artifacts"][0]["path"],
        document["steps"][1]["artifacts"][0]["path"]
    );
    assert_eq!(
        document["steps"][0]["artifacts"][0]["preview"],
        document["steps"][1]["artifacts"][0]["preview"]
    );
    let artifact_dir = Path::new(&result.evidence_path)
        .parent()
        .unwrap()
        .join("artifacts");
    assert_eq!(std::fs::read_dir(artifact_dir).unwrap().count(), 2);

    let report = std::fs::read_to_string(result.report_path).unwrap();
    let before = report.find("## Before").unwrap();
    let clicks = report.find("## Step: Clicks complete").unwrap();
    let clicked_artifact = report.find("[Clicked frame]").unwrap();
    let reload = report.find("## Step: Hot reload complete").unwrap();
    let reloaded_artifact = report.find("[Reloaded frame]").unwrap();
    let after = report.find("## After").unwrap();
    assert!(
        before < clicks
            && clicks < clicked_artifact
            && clicked_artifact < reload
            && reload < reloaded_artifact
            && reloaded_artifact < after,
        "{report}"
    );
    assert!(
        report.contains("Counter reached two with the old theme.")
            && report.contains("- **Counter:** 2")
            && report.contains("The new theme appeared without resetting the counter.")
            && report.contains("- **Theme:** teal")
            && report.contains("  - [preview]")
            && report.contains("(Passed; step: Clicks complete)"),
        "{report}"
    );
}

#[test]
fn oversized_artifact_gets_one_bounded_preview_and_keeps_its_source_bytes() {
    let (_temp, project, env, state) = fixture();
    let source = state.parent().unwrap().join("wide.png");
    let source_bytes = solid_png(2000, 1000);
    std::fs::write(&source, &source_bytes).unwrap();

    let result = record_at(
        &project,
        &env,
        &envelope(&[("Wide before", &source)], &[("Wide after", &source)]),
        UNIX_EPOCH,
    )
    .unwrap();
    let document: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&result.evidence_path).unwrap()).unwrap();
    let before = &document["before"]["artifacts"][0];
    let after = &document["after"]["artifacts"][0];
    assert_eq!(before["path"], after["path"]);
    assert_eq!(before["preview"], after["preview"]);
    assert_eq!(before["width"], 2000);
    assert_eq!(before["height"], 1000);
    assert_eq!(before["preview"]["width"], 1568);
    assert_eq!(before["preview"]["height"], 784);

    let run_dir = Path::new(&result.evidence_path).parent().unwrap();
    let artifact_path = run_dir.join(before["path"].as_str().unwrap());
    let preview_path = run_dir.join(before["preview"]["path"].as_str().unwrap());
    assert_eq!(std::fs::read(&artifact_path).unwrap(), source_bytes);
    let preview_bytes = std::fs::read(&preview_path).unwrap();
    assert_eq!(before["preview"]["sha256"], sha256_hex(&preview_bytes));
    assert_eq!(before["preview"]["bytes"], preview_bytes.len() as u64);
    assert_eq!(
        image::load_from_memory(&preview_bytes)
            .unwrap()
            .dimensions(),
        (1568, 784)
    );
    assert_eq!(
        std::fs::read_dir(run_dir.join("artifacts"))
            .unwrap()
            .count(),
        2
    );

    let report = std::fs::read_to_string(result.report_path).unwrap();
    let preview_relative = before["preview"]["path"].as_str().unwrap();
    let artifact_relative = before["path"].as_str().unwrap();
    // The report offers the preview but must never replace the primary evidence with it: a
    // reader of the Markdown alone still has to reach and verify the full capture.
    assert!(report.contains(preview_relative), "{report}");
    assert!(report.contains("1568x784"), "{report}");
    assert!(report.contains(artifact_relative), "{report}");
    assert!(report.contains("2000x1000"), "{report}");
}

#[test]
fn preview_bytes_count_toward_the_total_budget() {
    let (_temp, project, env, state) = fixture();
    let mut paths = Vec::new();
    for seed in 1..=5 {
        let path = state.parent().unwrap().join(format!("noise-{seed}.png"));
        let bytes = noisy_png(1569, 1569, seed);
        assert!(bytes.len() < 8 * 1024 * 1024, "{}", bytes.len());
        std::fs::write(&path, bytes).unwrap();
        paths.push(path);
    }
    let mut input: serde_json::Value = serde_json::from_slice(&envelope(
        &[("noise", paths[0].as_path())],
        &[("noise", paths[4].as_path())],
    ))
    .unwrap();
    input["steps"] = serde_json::json!([
        {"label":"one","summary":"","observations":[],"artifacts":[{"kind":"screenshot","label":"noise","source":paths[1]}]},
        {"label":"two","summary":"","observations":[],"artifacts":[{"kind":"screenshot","label":"noise","source":paths[2]}]},
        {"label":"three","summary":"","observations":[],"artifacts":[{"kind":"screenshot","label":"noise","source":paths[3]}]}
    ]);

    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&input).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("artifacts and previews exceed 64 MiB total"),
        "{error}"
    );
    assert!(std::fs::read_dir(state.join("runs"))
        .unwrap()
        .next()
        .is_none());
}

#[test]
fn collision_suffixing_and_atomic_failure_cleanup() {
    let (_temp, project, env, state) = fixture();
    let image = state.parent().unwrap().join("image");
    std::fs::write(&image, solid_png(1, 1)).unwrap();
    let now = UNIX_EPOCH + Duration::from_secs(1_704_067_200);
    let first = record_at(&project, &env, &envelope(&[], &[("Image", &image)]), now).unwrap();
    let second = record_at(&project, &env, &envelope(&[], &[]), now).unwrap();
    assert_eq!(first.run_id, "20240101-000000-flutter");
    assert_eq!(second.run_id, "20240101-000000-flutter-2");
    let bad = state.parent().unwrap().join("bad");
    std::fs::write(&bad, "not image").unwrap();
    assert!(record_at(
        &project,
        &env,
        &envelope(&[("Good", &image)], &[("Bad", &bad)]),
        now
    )
    .is_err());
    let names = std::fs::read_dir(state.join("runs"))
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    assert_eq!(names.len(), 2, "{names:?}");
    assert!(names
        .iter()
        .all(|name| !name.starts_with(".pickforge-evidence-")));
}

#[test]
fn rejects_receipt_schema_paths_controls_unknown_fields_and_limits() {
    let (_temp, project, env, state) = fixture();
    let valid = envelope(&[], &[]);
    let cases = [
        // Version 0 is below the accepted range and a future version is above it. Version 1 is
        // still valid input: the new fields are derived, so the input shape never changed.
        serde_json::json!({"schemaVersion":0,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]}}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION + 1,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]}}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x\n# fake","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]}}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]},"sourceChanges":["../secret"]}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x","outcome":"passed","before":{"summary":"safe\u{202e}spoof","observations":[],"artifacts":[]},"after":{"summary":"","observations":[] ,"artifacts":[]}}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]},"sourceChanges":["lib/safe\u{2066}spoof.dart"]}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"steps":[{"label":"safe\u{202e}spoof","summary":"","observations":[],"artifacts":[]}],"after":{"summary":"","observations":[],"artifacts":[]}}),
        serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"x","outcome":"passed","before":{"summary":"","observations":[],"artifacts":[]},"after":{"summary":"","observations":[],"artifacts":[]},"unknown":1}),
    ];
    for case in cases {
        assert!(
            record_at(
                &project,
                &env,
                &serde_json::to_vec(&case).unwrap(),
                UNIX_EPOCH
            )
            .is_err(),
            "{case}"
        );
    }
    // Callers written against versions 1 to 3 keep working. Recorded documents carry the
    // current version and project the absent intermediate states as an empty ordered array.
    for (offset, version) in [1, 2, 3].into_iter().enumerate() {
        let mut legacy: serde_json::Value = serde_json::from_slice(&valid).unwrap();
        legacy["schemaVersion"] = serde_json::json!(version);
        legacy.as_object_mut().unwrap().remove("steps");
        let recorded = record_at(
            &project,
            &env,
            &serde_json::to_vec(&legacy).unwrap(),
            UNIX_EPOCH + Duration::from_secs(offset as u64),
        )
        .unwrap_or_else(|error| panic!("a version {version} document failed: {error}"));
        assert_eq!(recorded.schema_version, EVIDENCE_SCHEMA_VERSION);
        let document: serde_json::Value =
            serde_json::from_slice(&std::fs::read(recorded.evidence_path).unwrap()).unwrap();
        assert_eq!(document["schemaVersion"], EVIDENCE_SCHEMA_VERSION);
        assert_eq!(document["steps"], serde_json::json!([]));
    }

    let bidi_artifact = project.join("image\u{202e}.png");
    let bidi_input = envelope(&[("image", &bidi_artifact)], &[]);
    assert!(matches!(
        record_at(&project, &env, &bidi_input, UNIX_EPOCH),
        Err(EvidenceError::Input(_))
    ));
    assert!(matches!(
        record_at(&project, &env, &[b'x'; 1024 * 1024 + 1], UNIX_EPOCH),
        Err(EvidenceError::InputTooLarge)
    ));
    assert!(matches!(
        record_at(&project, &env, &[0xff], UNIX_EPOCH),
        Err(EvidenceError::InputUtf8)
    ));
    let mut receipt: serde_json::Value =
        serde_json::from_slice(&std::fs::read(state.join("project.json")).unwrap()).unwrap();
    receipt["schemaVersion"] = 9.into();
    std::fs::write(
        state.join("project.json"),
        serde_json::to_vec(&receipt).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        record_at(&project, &env, &valid, UNIX_EPOCH),
        Err(EvidenceError::Receipt(_))
    ));
    receipt["schemaVersion"] = 1.into();
    receipt["harnesses"] = serde_json::json!(["future-harness"]);
    std::fs::write(
        state.join("project.json"),
        serde_json::to_vec(&receipt).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        record_at(&project, &env, &valid, UNIX_EPOCH),
        Err(EvidenceError::Receipt(_))
    ));
}

#[test]
fn enforces_step_limit_and_rejects_ambiguous_check_references() {
    let (_temp, project, env, _state) = fixture();
    let valid: serde_json::Value = serde_json::from_slice(&envelope(&[], &[])).unwrap();

    let mut too_many = valid.clone();
    too_many["steps"] = serde_json::Value::Array(
        (0..=MAX_EVIDENCE_STEPS)
            .map(|index| {
                serde_json::json!({
                    "label":format!("step {index}"),
                    "summary":"",
                    "observations":[],
                    "artifacts":[]
                })
            })
            .collect(),
    );
    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&too_many).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains(&format!("steps exceeds {MAX_EVIDENCE_STEPS} entries")),
        "{error}"
    );

    let mut duplicate = valid.clone();
    duplicate["steps"] = serde_json::json!([
        {"label":"clicked","summary":"first","observations":[],"artifacts":[]},
        {"label":"clicked","summary":"second","observations":[],"artifacts":[]}
    ]);
    duplicate["checks"] = serde_json::json!([{
        "name":"desktop click","status":"passed","summary":"done","step":"clicked"
    }]);
    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&duplicate).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("step labels must be unique"),
        "{error}"
    );

    let mut redacted_duplicate = valid.clone();
    redacted_duplicate["steps"] = serde_json::json!([
        {"label":"token=first-secret","summary":"","observations":[],"artifacts":[]},
        {"label":"token=second-secret","summary":"","observations":[],"artifacts":[]}
    ]);
    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&redacted_duplicate).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error
            .to_string()
            .contains("must remain unique after redaction"),
        "{error}"
    );

    let mut unknown = valid;
    unknown["steps"] = serde_json::json!([
        {"label":"clicked","summary":"","observations":[],"artifacts":[]}
    ]);
    unknown["checks"] = serde_json::json!([{
        "name":"hot reload","status":"passed","summary":"done","step":"reloaded"
    }]);
    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&unknown).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("references unknown step"),
        "{error}"
    );
}

#[cfg(windows)]
#[test]
fn windows_refuses_hardlinked_receipts_and_source_images() {
    let (_temp, project, env, state) = fixture();
    let receipt = state.join("project.json");
    std::fs::hard_link(&receipt, state.join("receipt-link.json")).unwrap();
    let error = record_at(&project, &env, &envelope(&[], &[]), UNIX_EPOCH).unwrap_err();
    assert!(error.to_string().contains("hardlinked"), "{error}");

    std::fs::remove_file(state.join("receipt-link.json")).unwrap();
    let image = project.join("source.png");
    std::fs::write(&image, solid_png(1, 1)).unwrap();
    std::fs::hard_link(&image, project.join("source-link.png")).unwrap();
    let error = record_at(
        &project,
        &env,
        &envelope(&[("hardlink", &image)], &[]),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(error.to_string().contains("hardlinked"), "{error}");
}

#[test]
fn v1_flutter_receipt_remains_compatible_with_pack_v2_and_future_fields() {
    let (_temp, project, env, state) = fixture();
    let receipt_path = state.join("project.json");
    let mut receipt: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&receipt_path).unwrap()).unwrap();
    assert_eq!(receipt["pack"]["version"], 2);
    receipt["pack"]["version"] = 1.into();
    receipt["futureReceiptField"] = serde_json::json!({"ignored": true});
    receipt["pack"]["futurePackField"] = "ignored".into();
    std::fs::write(&receipt_path, serde_json::to_vec(&receipt).unwrap()).unwrap();

    let result = record_at(&project, &env, &envelope(&[], &[]), UNIX_EPOCH).unwrap();
    assert!(Path::new(&result.evidence_path).is_file());

    let mut request = InitRequest::new(&project);
    request.pack = IntegrationPack::flutter();
    request.harnesses = vec![Harness::Codex];
    let update = plan_init(&request, &env).unwrap();
    assert!(apply_init(&update, "pack-v2-update").changed);
    let updated: serde_json::Value =
        serde_json::from_slice(&std::fs::read(receipt_path).unwrap()).unwrap();
    assert_eq!(updated["pack"]["version"], 2);
}

#[test]
fn every_supported_secret_shape_is_absent_from_both_outputs() {
    let (_temp, project, env, state) = fixture();
    let source = state.parent().unwrap().join("redaction.png");
    std::fs::write(&source, solid_png(1, 1)).unwrap();
    let secrets = "safe-before token: \"quotedsecret\" safe-middle password='singlesecret' api_key=abc123 {\"token\":\"jsonsecret\"} Authorization: Bearer authsecret safe-after eyJabc.def.ghi ghp_123456789 sk-123456789 AKIA1234567890123456 Cookie: sid=cookiesecret";
    let step_label = "Clicked token=step-label-secret";
    let input = serde_json::to_vec(&serde_json::json!({"schemaVersion":EVIDENCE_SCHEMA_VERSION,"scenario":"Secrets test","outcome":"inconclusive","before":{"summary":secrets,"observations":[{"label":"safe","value":secrets}],"artifacts":[]},"steps":[{"label":step_label,"summary":secrets,"observations":[{"label":"token=observation-label-secret","value":secrets}],"artifacts":[{"kind":"screenshot","label":"token=artifact-label-secret","source":source}]}],"after":{"summary":secrets,"observations":[],"artifacts":[]},"sourceChanges":[],"checks":[{"name":"check","status":"skipped","summary":secrets,"step":step_label}],"limitations":[secrets]})).unwrap();
    let result = record_at(&project, &env, &input, UNIX_EPOCH).unwrap();
    let outputs = [
        std::fs::read_to_string(result.evidence_path).unwrap(),
        std::fs::read_to_string(result.report_path).unwrap(),
    ];
    assert!(outputs[0].contains("[REDACTED]"), "{}", outputs[0]);
    assert!(outputs[1].contains("\\[REDACTED\\]"), "{}", outputs[1]);
    for output in &outputs {
        assert!(
            output.contains("safe-before") && output.contains("safe-after"),
            "{output}"
        );
    }
    for secret in [
        "quotedsecret",
        "singlesecret",
        "abc123",
        "jsonsecret",
        "authsecret",
        "cookiesecret",
        "step-label-secret",
        "observation-label-secret",
        "artifact-label-secret",
        "eyJabc.def.ghi",
        "ghp_123456789",
        "sk-123456789",
        "AKIA1234567890123456",
    ] {
        for output in &outputs {
            assert!(!output.contains(secret), "{secret} leaked in {output}");
        }
    }
}

#[test]
fn enforces_image_magic_size_count_and_total_limits() {
    let (_temp, project, env, state) = fixture();
    let oversized = state.parent().unwrap().join("oversized");
    let mut bytes = vec![0; 8 * 1024 * 1024 + 1];
    bytes[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    std::fs::write(&oversized, bytes).unwrap();
    assert!(record_at(
        &project,
        &env,
        &envelope(&[("large", &oversized)], &[]),
        UNIX_EPOCH
    )
    .is_err());

    let small = state.parent().unwrap().join("small");
    std::fs::write(&small, solid_png(1, 1)).unwrap();
    let too_many = (0..9)
        .map(|_| ("image", small.as_path()))
        .collect::<Vec<_>>();
    assert!(record_at(&project, &env, &envelope(&too_many, &too_many), UNIX_EPOCH).is_err());

    let artifact = || serde_json::json!({"kind":"screenshot","label":"image","source":small});
    let mut distributed: serde_json::Value = serde_json::from_slice(&envelope(&[], &[])).unwrap();
    distributed["before"]["artifacts"] = serde_json::json!([artifact()]);
    distributed["steps"] = serde_json::json!([
        {"label":"one","summary":"","observations":[],"artifacts":(0..8).map(|_| artifact()).collect::<Vec<_>>()},
        {"label":"two","summary":"","observations":[],"artifacts":(0..7).map(|_| artifact()).collect::<Vec<_>>()}
    ]);
    distributed["after"]["artifacts"] = serde_json::json!([artifact()]);
    let error = record_at(
        &project,
        &env,
        &serde_json::to_vec(&distributed).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err();
    assert!(
        error.to_string().contains("at most 16 artifacts"),
        "{error}"
    );

    let mut paths = Vec::new();
    for index in 0..9u8 {
        let path = state.parent().unwrap().join(format!("large-{index}"));
        let mut image = vec![index; 7_500_000];
        image[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
        std::fs::write(&path, image).unwrap();
        paths.push(path);
    }
    let before = paths[..8]
        .iter()
        .map(|path| ("large", path.as_path()))
        .collect::<Vec<_>>();
    let after = [("large", paths[8].as_path())];
    assert!(record_at(&project, &env, &envelope(&before, &after), UNIX_EPOCH).is_err());
    assert!(std::fs::read_dir(state.join("runs"))
        .unwrap()
        .next()
        .is_none());
}

#[cfg(unix)]
#[test]
fn refuses_symlink_hardlink_and_nonregular_artifacts() {
    use std::os::unix::fs::symlink;
    let (_temp, project, env, state) = fixture();
    let image = state.parent().unwrap().join("image");
    std::fs::write(&image, solid_png(1, 1)).unwrap();
    let symlink_path = state.parent().unwrap().join("link");
    symlink(&image, &symlink_path).unwrap();
    let hardlink = state.parent().unwrap().join("hard");
    std::fs::hard_link(&image, &hardlink).unwrap();
    for source in [&symlink_path, &hardlink, state.parent().unwrap()] {
        assert!(record_at(
            &project,
            &env,
            &envelope(&[("bad", source)], &[]),
            UNIX_EPOCH
        )
        .is_err());
    }
}

#[test]
fn records_unknown_check_status_for_heuristic_accessibility_checks() {
    let (_temp, project, env, _state) = fixture();
    let mut input: serde_json::Value = serde_json::from_slice(&envelope(&[], &[])).unwrap();
    input["checks"] = serde_json::json!([
        {
            "name": "heuristic:android-small-touch-target",
            "status": "failed",
            "summary": "Heuristic flagged 1 of 4 clickable node(s) smaller than 48dp at 420dpi."
        },
        {
            "name": "heuristic:android-unlabeled-clickable",
            "status": "passed",
            "summary": "Heuristic checked 4 clickable node(s): all had labels (not a replacement for ATF)."
        },
        {
            "name": "heuristic:android-clipping",
            "status": "unknown",
            "summary": "Unknown from a uiautomator dump."
        },
        {
            "name": "heuristic:android-overlap",
            "status": "unknown",
            "summary": "Unknown from a uiautomator dump."
        },
        {
            "name": "heuristic:android-contrast",
            "status": "unknown",
            "summary": "Unknown from a uiautomator dump."
        }
    ]);
    let result = record_at(
        &project,
        &env,
        &serde_json::to_vec(&input).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_200),
    )
    .unwrap();
    let doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&result.evidence_path).unwrap()).unwrap();
    let checks = doc["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 5);
    assert_eq!(checks[2]["name"], "heuristic:android-clipping");
    assert_eq!(checks[2]["status"], "unknown");
    assert_eq!(checks[3]["status"], "unknown");
    assert_eq!(checks[4]["status"], "unknown");
    let report = std::fs::read_to_string(&result.report_path).unwrap();
    assert!(report.contains("**heuristic:android-clipping** (Unknown)"));
    assert!(report.contains("**heuristic:android-overlap** (Unknown)"));
    assert!(report.contains("**heuristic:android-contrast** (Unknown)"));
}

#[test]
fn records_rule_results_with_provenance_links_rerun_pass_and_epistemic_guards() {
    let (_temp, project, env, state) = fixture();
    let dir = state.parent().unwrap();
    let tree_fail = dir.join("ui-tree-fail.xml");
    let tree_pass = dir.join("ui-tree-pass.xml");
    let log_fail = dir.join("logcat-fail.txt");
    let log_pass = dir.join("logcat-pass.txt");
    std::fs::write(
        &tree_fail,
        "<hierarchy><node clickable=\"true\"/></hierarchy>",
    )
    .unwrap();
    std::fs::write(
        &tree_pass,
        "<hierarchy><node clickable=\"true\" content-desc=\"Add note\"/></hierarchy>",
    )
    .unwrap();
    std::fs::write(&log_fail, "I/Intake: Saved SYNTH-MRN-9001\n").unwrap();
    std::fs::write(&log_pass, "I/Intake: Saved status=ok\n").unwrap();

    let build_envelope = |tree: &Path, log: &Path, log_passed: bool, label_passed: bool| {
        serde_json::json!({
            "schemaVersion": 4,
            "scenario": "Patient intake rules check",
            "outcome": if log_passed && label_passed { "passed" } else { "failed" },
            "before": {
                "summary": "Captured intake screen and logcat",
                "capture": {
                    "capturedAt": "2026-10-28T16:00:00Z",
                    "appBuild": "0.1.0-debug",
                    "observed": { "density": 420, "fontScale": 1.0, "darkMode": false, "locale": "en-US" }
                },
                "observations": [],
                "artifacts": [
                    { "kind": "tree", "origin": "android-ui-tree", "label": "Intake UI tree", "source": tree, "capturedAt": "2026-10-28T16:00:00Z" },
                    { "kind": "log", "origin": "android-logcat", "label": "Intake logcat", "source": log, "capturedAt": "2026-10-28T16:00:01Z" }
                ]
            },
            "after": { "summary": "Completed rules pass", "observations": [], "artifacts": [] },
            "sourceChanges": [],
            "checks": [],
            "ruleResults": [
                {
                    "id": "R-A11Y-LABEL",
                    "title": "Every tappable control has a label",
                    "source": "examples/local-rules-verdicts/rules.md",
                    "version": "1.0",
                    "method": "tree-check",
                    "status": if label_passed { "passed" } else { "failed" },
                    "scope": "PatientIntakeActivity intake form",
                    "phase": "before",
                    "evidence": ["Intake UI tree"],
                    "summary": if label_passed { "All tappable controls expose labels." } else { "btn_quick_note lacks label; token=ghp_123456789012345678901234567890123456" }
                },
                {
                    "id": "R-PRIV-LOGCAT-CANARY",
                    "title": "Synthetic patient identifiers never reach logcat",
                    "source": "examples/local-rules-verdicts/rules.md",
                    "version": "1.0",
                    "method": "log-search",
                    "status": if log_passed { "passed" } else { "failed" },
                    "scope": "PatientIntakeActivity save flow",
                    "phase": "before",
                    "evidence": ["Intake logcat"],
                    "summary": if log_passed { "Synthetic canary SYNTH-MRN-9001 was not found in this run." } else { "Found SYNTH-MRN-9001 in logcat." }
                },
                {
                    "id": "R-A11Y-CONTRAST",
                    "title": "Body text contrast ratio is at least 4.5:1",
                    "source": "examples/local-rules-verdicts/rules.md",
                    "version": "1.0",
                    "method": "uncheckable",
                    "status": "unverified",
                    "scope": "PatientIntakeActivity intake form",
                    "phase": "before",
                    "evidence": ["Intake UI tree"],
                    "summary": "Pickforge cannot compute contrast ratio from UI tree alone."
                }
            ]
        })
    };

    // 1. Seeded failures recorded with resolved artifact links, auto deviceState, and secret redaction.
    let failing = record_at(
        &project,
        &env,
        &serde_json::to_vec(&build_envelope(&tree_fail, &log_fail, false, false)).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_300),
    )
    .unwrap();
    let fail_doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&failing.evidence_path).unwrap()).unwrap();
    let fail_rules = fail_doc["ruleResults"].as_array().unwrap();
    assert_eq!(fail_rules.len(), 3);
    assert_eq!(fail_rules[0]["status"], "failed");
    assert_eq!(
        fail_rules[0]["source"],
        "examples/local-rules-verdicts/rules.md"
    );
    assert_eq!(fail_rules[0]["version"], "1.0");
    assert!(fail_rules[0]["deviceState"]
        .as_str()
        .unwrap()
        .contains("density=420"));
    assert_eq!(fail_rules[0]["evidence"][0]["status"], "captured");
    assert!(!fail_rules[0]["summary"]
        .as_str()
        .unwrap()
        .contains("ghp_123456"));
    assert_eq!(fail_rules[1]["status"], "failed");
    assert_eq!(fail_rules[2]["status"], "unverified");

    // 2. Fix failures and rerun: checkable rules pass, log-search keeps non-proof disclaimer, uncheckable stays unverified.
    let passing = record_at(
        &project,
        &env,
        &serde_json::to_vec(&build_envelope(&tree_pass, &log_pass, true, true)).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_400),
    )
    .unwrap();
    let pass_report = std::fs::read_to_string(&passing.report_path).unwrap();
    assert!(pass_report.contains("## Rule verdicts"));
    assert!(pass_report.contains("R-A11Y-LABEL"));
    assert!(pass_report.contains("not found in this run; log search is not proof of absence"));
    assert!(pass_report.contains(
        "**R-A11Y-CONTRAST** — Body text contrast ratio is at least 4.5:1 (unverified, uncheckable; phase: before)"
    ));

    // 3. Reject epistemic violations: uncheckable marked passed, log-search missing disclaimer, ungrounded verdict, unknown evidence label.
    let mut bad_uncheckable = build_envelope(&tree_pass, &log_pass, true, true);
    bad_uncheckable["ruleResults"][2]["status"] = serde_json::json!("passed");
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&bad_uncheckable).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    let mut bad_log_claim = build_envelope(&tree_pass, &log_pass, true, true);
    bad_log_claim["ruleResults"][1]["summary"] = serde_json::json!("Proven absent from app.");
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&bad_log_claim).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    let mut bad_ungrounded = build_envelope(&tree_pass, &log_pass, true, true);
    bad_ungrounded["ruleResults"][0]["evidence"] = serde_json::json!([]);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&bad_ungrounded).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    let mut bad_label = build_envelope(&tree_pass, &log_pass, true, true);
    bad_label["ruleResults"][0]["evidence"] = serde_json::json!(["Nonexistent artifact"]);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&bad_label).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    // 4. Pre-redaction label resolution: redaction must never alias an unknown label to a present artifact,
    //    and error messages must never echo unredacted secrets from rejected labels.
    let mut alias_attempt = build_envelope(&tree_pass, &log_pass, true, true);
    alias_attempt["before"]["artifacts"][1]["label"] =
        serde_json::json!("log token=synthetic-present");
    alias_attempt["ruleResults"][1]["evidence"] =
        serde_json::json!(["log token=synthetic-missing"]);
    let alias_err = record_at(
        &project,
        &env,
        &serde_json::to_vec(&alias_attempt).unwrap(),
        UNIX_EPOCH,
    )
    .unwrap_err()
    .to_string();
    assert!(!alias_err.contains("synthetic-missing"));
    assert!(alias_err.contains("[REDACTED]"));

    // 5. Phase-consistent device state, strict phase scoping, step:<label> support, and multi-phase rejection.
    let mut phase_case = build_envelope(&tree_pass, &log_pass, true, true);
    phase_case["before"]["capture"]["observed"]["density"] = serde_json::json!(320);
    phase_case["after"]["capture"] = serde_json::json!({
        "capturedAt": "2026-10-28T16:01:00Z",
        "observed": { "density": 560 }
    });
    phase_case["after"]["artifacts"] = serde_json::json!([
        { "kind": "log", "origin": "android-logcat", "label": "After logcat", "source": &log_pass, "capturedAt": "2026-10-28T16:01:00Z" }
    ]);
    phase_case["steps"] = serde_json::json!([
        {
            "label": "toggle",
            "summary": "Toggled view",
            "capture": { "capturedAt": "2026-10-28T16:00:30Z", "observed": { "density": 480 } },
            "observations": [],
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "Step tree", "source": &tree_pass, "capturedAt": "2026-10-28T16:00:30Z" }
            ]
        }
    ]);
    phase_case["ruleResults"][0]
        .as_object_mut()
        .unwrap()
        .remove("phase");
    phase_case["ruleResults"][2]["phase"] = serde_json::json!("step:toggle");
    phase_case["ruleResults"][2]["evidence"] = serde_json::json!(["Step tree"]);
    let phased = record_at(
        &project,
        &env,
        &serde_json::to_vec(&phase_case).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_500),
    )
    .unwrap();
    let phased_doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&phased.evidence_path).unwrap()).unwrap();
    assert!(phased_doc["ruleResults"][0]["deviceState"]
        .as_str()
        .unwrap()
        .contains("density=320"));
    assert!(!phased_doc["ruleResults"][0]["deviceState"]
        .as_str()
        .unwrap()
        .contains("560"));
    assert_eq!(phased_doc["ruleResults"][2]["phase"], "step:toggle");
    assert!(phased_doc["ruleResults"][2]["deviceState"]
        .as_str()
        .unwrap()
        .contains("density=480"));

    // A step literally named "before" must stay distinct from the run's "before" phase.
    let mut before_step_case = build_envelope(&tree_pass, &log_pass, true, true);
    before_step_case["before"]["capture"]["observed"]["density"] = serde_json::json!(320);
    before_step_case["steps"] = serde_json::json!([
        {
            "label": "before",
            "summary": "Step named before",
            "capture": { "capturedAt": "2026-10-28T16:00:30Z", "observed": { "density": 560 } },
            "observations": [],
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "Step before tree", "source": &tree_pass, "capturedAt": "2026-10-28T16:00:30Z" }
            ]
        }
    ]);
    let mut step_rule = before_step_case["ruleResults"][0].clone();
    step_rule["phase"] = serde_json::json!("step:before");
    step_rule["evidence"] = serde_json::json!(["Step before tree"]);
    before_step_case["ruleResults"]
        .as_array_mut()
        .unwrap()
        .push(step_rule);
    let before_step_recorded = record_at(
        &project,
        &env,
        &serde_json::to_vec(&before_step_case).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_600),
    )
    .unwrap();
    let before_step_doc: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(&before_step_recorded.evidence_path).unwrap(),
    )
    .unwrap();
    assert_eq!(before_step_doc["ruleResults"][0]["phase"], "before");
    assert!(before_step_doc["ruleResults"][0]["deviceState"]
        .as_str()
        .unwrap()
        .contains("density=320"));
    assert_eq!(before_step_doc["ruleResults"][3]["phase"], "step:before");
    assert!(before_step_doc["ruleResults"][3]["deviceState"]
        .as_str()
        .unwrap()
        .contains("density=560"));

    let mut wrong_phase = phase_case.clone();
    wrong_phase["ruleResults"][0]["phase"] = serde_json::json!("after");
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&wrong_phase).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    let mut multi_phase = phase_case.clone();
    multi_phase["ruleResults"][0]["evidence"] =
        serde_json::json!(["Intake UI tree", "After logcat"]);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&multi_phase).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    // 6. Whitespace-only (including Unicode BOM U+FEFF) rule fields must be rejected so writer and reader agree.
    for blank in ["   ", "\u{FEFF}"] {
        let mut blank_id = build_envelope(&tree_pass, &log_pass, true, true);
        blank_id["ruleResults"][0]["id"] = serde_json::json!(blank);
        assert!(record_at(
            &project,
            &env,
            &serde_json::to_vec(&blank_id).unwrap(),
            UNIX_EPOCH
        )
        .is_err());
    }

    // 7. A passing/failed rule must link at least one captured artifact matching its method kind.
    let mut wrong_kind = build_envelope(&tree_pass, &log_pass, true, true);
    wrong_kind["ruleResults"][0]["method"] = serde_json::json!("screenshot-review");
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&wrong_kind).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    // 8. Passing log-search qualifier must survive redaction, and blank step labels must be rejected.
    let mut redacted_qualifier = build_envelope(&tree_pass, &log_pass, true, true);
    redacted_qualifier["ruleResults"][1]["summary"] =
        serde_json::json!(r#"Example log token="not found in this run""#);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&redacted_qualifier).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    let mut blank_step = build_envelope(&tree_pass, &log_pass, true, true);
    blank_step["steps"] = serde_json::json!([
        {
            "label": "   ",
            "summary": "Blank step",
            "observations": [],
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "Blank step tree", "source": &tree_pass, "capturedAt": "2026-10-28T16:00:30Z" }
            ]
        }
    ]);
    blank_step["ruleResults"][0]["phase"] = serde_json::json!("step:   ");
    blank_step["ruleResults"][0]["evidence"] = serde_json::json!(["Blank step tree"]);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&blank_step).unwrap(),
        UNIX_EPOCH
    )
    .is_err());

    // 9. Rule evidence links preserve exact phase + artifactIndex even when redaction makes labels collide.
    let mut colliding_unavailable = build_envelope(&tree_pass, &log_pass, true, true);
    colliding_unavailable["before"]["artifacts"] = serde_json::json!([
        { "kind": "tree", "origin": "android-ui-tree", "label": "Tree token=alpha", "unavailable": "first timeout", "capturedAt": "2026-10-28T16:00:00Z" },
        { "kind": "tree", "origin": "android-ui-tree", "label": "Tree token=beta", "unavailable": "second timeout", "capturedAt": "2026-10-28T16:00:01Z" }
    ]);
    colliding_unavailable["ruleResults"] = serde_json::json!([
        {
            "id": "R-A11Y-LABEL",
            "title": "Every tappable control has a label",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "PatientIntakeActivity intake form",
            "phase": "before",
            "evidence": ["Tree token=beta"],
            "summary": "Tree capture timed out on second attempt."
        }
    ]);
    let unavail_rec = record_at(
        &project,
        &env,
        &serde_json::to_vec(&colliding_unavailable).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_500),
    )
    .unwrap();
    let unavail_doc: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&unavail_rec.evidence_path).unwrap())
            .unwrap();
    let link = &unavail_doc["ruleResults"][0]["evidence"][0];
    assert_eq!(link["phase"], "before");
    assert_eq!(link["artifactIndex"], 1);
    assert_eq!(link["status"], "unavailable");
    assert_eq!(link["label"], "Tree token=[REDACTED]");
    let unavail_report = std::fs::read_to_string(&unavail_rec.report_path).unwrap();
    assert!(unavail_report.contains(r"[before #1] Tree token=\[REDACTED\]"));
    assert!(unavail_report.contains(r"Tree token=\[REDACTED\] (before #1, unavailable)"));

    // 10. Distinct step names whose whitespace collapses identically in Markdown (`save intake`
    //     vs `save  intake`) must get distinct visible phase slots in both artifact rows and
    //     rule verdict evidence links.
    let mut ws_collision = build_envelope(&tree_pass, &log_pass, true, true);
    ws_collision["steps"] = serde_json::json!([
        {
            "label": "save intake",
            "summary": "First save attempt.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "Intake tree", "unavailable": "first timeout", "capturedAt": "2026-10-28T16:01:00Z" }
            ]
        },
        {
            "label": "save  intake",
            "summary": "Second save attempt.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "Intake tree", "unavailable": "second timeout", "capturedAt": "2026-10-28T16:01:01Z" }
            ]
        }
    ]);
    ws_collision["checks"] = serde_json::json!([
        { "name": "intake-check", "status": "passed", "step": "save  intake", "summary": "Checked second step." }
    ]);
    ws_collision["ruleResults"] = serde_json::json!([
        {
            "id": "R check",
            "title": "Every tappable control has a label",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "PatientIntakeActivity intake form",
            "phase": "step:save  intake",
            "evidence": ["Intake tree"],
            "summary": "Second capture timed out."
        },
        {
            "id": "R  check",
            "title": "Every tappable control has a label (duplicate whitespace id)",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "PatientIntakeActivity intake form",
            "phase": "step:save  intake",
            "evidence": ["Intake tree"],
            "summary": "Second capture timed out."
        }
    ]);
    let ws_rec = record_at(
        &project,
        &env,
        &serde_json::to_vec(&ws_collision).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_600),
    )
    .unwrap();
    let ws_report = std::fs::read_to_string(&ws_rec.report_path).unwrap();
    assert!(
        ws_report.contains("[step:save intake (1) #0] Intake tree"),
        "{ws_report}"
    );
    assert!(
        ws_report.contains("[step:save intake (2) #0] Intake tree"),
        "{ws_report}"
    );
    assert!(
        ws_report.contains("; step: save intake (2)): Checked second step."),
        "{ws_report}"
    );
    assert!(ws_report.contains("- **R check (1)** —"), "{ws_report}");
    assert!(ws_report.contains("- **R check (2)** —"), "{ws_report}");
    assert!(
        ws_report.contains("phase: step:save intake (2)"),
        "{ws_report}"
    );
    assert!(
        ws_report.contains("Intake tree (step:save intake (2) #0, unavailable)"),
        "{ws_report}"
    );
    // Without ruleResults, whitespace-colliding step labels are NOT renamed (byte-exact legacy compatibility).
    let mut legacy_ws = ws_collision.clone();
    legacy_ws.as_object_mut().unwrap().remove("ruleResults");
    let legacy_rec = record_at(
        &project,
        &env,
        &serde_json::to_vec(&legacy_ws).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_660),
    )
    .unwrap();
    let legacy_report = std::fs::read_to_string(&legacy_rec.report_path).unwrap();
    assert!(
        !legacy_report.contains("save intake (1)"),
        "{legacy_report}"
    );
    assert!(
        !legacy_report.contains("save intake (2)"),
        "{legacy_report}"
    );
    assert!(
        legacy_report.contains("## Step: save intake"),
        "{legacy_report}"
    );
    // Runs without ruleResults continue accepting legacy whitespace-only step labels (base behavior).
    let mut legacy_space_step = build_envelope(&tree_pass, &log_pass, true, true);
    legacy_space_step
        .as_object_mut()
        .unwrap()
        .remove("ruleResults");
    legacy_space_step["steps"] = serde_json::json!([
        { "label": " ", "summary": "Legacy single-space step.", "artifacts": [] }
    ]);
    assert!(record_at(
        &project,
        &env,
        &serde_json::to_vec(&legacy_space_step).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_720),
    )
    .is_ok());
    // Entity-bearing step labels and rule IDs escape `&` in rule-bearing Markdown reports so
    // `save&copy;` vs `save©` and `R&copy;` vs `R©` never render identically.
    let mut entity_doc = build_envelope(&tree_pass, &log_pass, true, true);
    entity_doc["steps"] = serde_json::json!([
        {
            "label": "save&copy;",
            "summary": "Entity step.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "T1", "unavailable": "timeout", "capturedAt": "2026-10-28T16:02:00Z" }
            ]
        },
        {
            "label": "save©",
            "summary": "Literal copyright step.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "T1", "unavailable": "timeout", "capturedAt": "2026-10-28T16:02:01Z" }
            ]
        }
    ]);
    entity_doc["checks"] = serde_json::json!([
        { "name": "c1", "status": "passed", "step": "save&copy;", "summary": "Entity check." }
    ]);
    entity_doc["ruleResults"] = serde_json::json!([
        {
            "id": "R&copy;",
            "title": "Entity rule",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save&copy;",
            "evidence": ["T1"],
            "summary": "Unverified."
        },
        {
            "id": "R©",
            "title": "Literal rule",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save&copy;",
            "evidence": ["T1"],
            "summary": "Unverified."
        }
    ]);
    let entity_rec = record_at(
        &project,
        &env,
        &serde_json::to_vec(&entity_doc).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_780),
    )
    .unwrap();
    let entity_report = std::fs::read_to_string(&entity_rec.report_path).unwrap();
    assert!(
        entity_report.contains(r"## Step: save\&copy;"),
        "{entity_report}"
    );
    assert!(entity_report.contains("## Step: save©"), "{entity_report}");
    assert!(
        entity_report.contains(r"; step: save\&copy;): Entity check."),
        "{entity_report}"
    );
    assert!(
        entity_report.contains(r"[step:save\&copy; #0] T1"),
        "{entity_report}"
    );
    assert!(
        entity_report.contains(r"- **R\&copy;** — Entity rule"),
        "{entity_report}"
    );
    assert!(
        entity_report.contains("- **R©** — Literal rule"),
        "{entity_report}"
    );
    // Invisible zero-width characters (e.g. U+FEFF) cannot make distinct step labels or rule IDs
    // look identical, and rule ID / title use separate Markdown spans so embedded `—` stays clear.
    let mut zw_doc = build_envelope(&tree_pass, &log_pass, true, true);
    zw_doc["steps"] = serde_json::json!([
        {
            "label": "save",
            "summary": "Plain save.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "T1", "unavailable": "timeout", "capturedAt": "2026-10-28T16:03:00Z" }
            ]
        },
        {
            "label": "save\u{FEFF}",
            "summary": "BOM save.",
            "artifacts": [
                { "kind": "tree", "origin": "android-ui-tree", "label": "T1", "unavailable": "timeout", "capturedAt": "2026-10-28T16:03:01Z" }
            ]
        }
    ]);
    zw_doc["ruleResults"] = serde_json::json!([
        {
            "id": "R",
            "title": "Labels — Check",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save",
            "evidence": ["T1"],
            "summary": "First."
        },
        {
            "id": "R\u{FEFF}",
            "title": "BOM variant",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save",
            "evidence": ["T1"],
            "summary": "Second."
        },
        {
            "id": "R — Labels",
            "title": "Check",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save\u{FEFF}",
            "evidence": ["T1"],
            "summary": "Third."
        },
        {
            "id": "save \u{180F} now",
            "title": "Invisible between spaces",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save",
            "evidence": ["T1"],
            "summary": "Fourth."
        },
        {
            "id": "save now",
            "title": "Plain space",
            "source": "examples/local-rules-verdicts/rules.md",
            "version": "1.0",
            "method": "tree-check",
            "status": "unverified",
            "scope": "Form",
            "phase": "step:save",
            "evidence": ["T1"],
            "summary": "Fifth."
        }
    ]);
    let zw_rec = record_at(
        &project,
        &env,
        &serde_json::to_vec(&zw_doc).unwrap(),
        UNIX_EPOCH + Duration::from_secs(1_704_067_840),
    )
    .unwrap();
    let zw_report = std::fs::read_to_string(&zw_rec.report_path).unwrap();
    assert!(zw_report.contains("## Step: save (1)"), "{zw_report}");
    assert!(
        zw_report.contains("## Step: save\u{FEFF} (2)"),
        "{zw_report}"
    );
    assert!(zw_report.contains("[step:save (1) #0] T1"), "{zw_report}");
    assert!(
        zw_report.contains("[step:save\u{FEFF} (2) #0] T1"),
        "{zw_report}"
    );
    assert!(
        zw_report.contains("- **R (1)** — Labels — Check"),
        "{zw_report}"
    );
    assert!(
        zw_report.contains("- **R\u{FEFF} (2)** — BOM variant"),
        "{zw_report}"
    );
    assert!(
        zw_report.contains("- **R — Labels** — Check"),
        "{zw_report}"
    );
    assert!(
        zw_report.contains("- **save \u{180F} now (3)** — Invisible between spaces"),
        "{zw_report}"
    );
    assert!(
        zw_report.contains("- **save now (4)** — Plain space"),
        "{zw_report}"
    );
    // Legacy recordings without ruleResults just under the 1 MiB input limit still succeed even
    // when generated metadata and pretty-printing push stored evidence.json past 1 MiB.
    let mut legacy_big = build_envelope(&tree_pass, &log_pass, false, false);
    legacy_big.as_object_mut().unwrap().remove("ruleResults");
    let big_obs: Vec<serde_json::Value> = (0..16)
        .map(|j| {
            serde_json::json!({
                "label": format!("obs-{j}"),
                "value": "v".repeat(1980)
            })
        })
        .collect();
    let big_steps: Vec<serde_json::Value> = (0..32)
        .map(|i| {
            serde_json::json!({
                "label": format!("step-{i}"),
                "summary": "s".repeat(500),
                "observations": big_obs,
                "artifacts": []
            })
        })
        .collect();
    legacy_big["steps"] = serde_json::Value::Array(big_steps);
    let legacy_big_bytes = serde_json::to_vec(&legacy_big).unwrap();
    assert!(legacy_big_bytes.len() < 1024 * 1024);
    let legacy_big_rec = record_at(
        &project,
        &env,
        &legacy_big_bytes,
        UNIX_EPOCH + Duration::from_secs(1_704_067_900),
    )
    .unwrap();
    assert!(
        std::fs::metadata(&legacy_big_rec.evidence_path)
            .unwrap()
            .len()
            > 1024 * 1024
    );
}
