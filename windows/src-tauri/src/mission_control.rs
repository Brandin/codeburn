//! Optional Windows-only consumer of the dock's existing quota result.
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;

#[derive(Serialize, Deserialize)]
enum Source {
    CodeBurn,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Provider {
    Codex,
}
#[derive(Serialize, Deserialize, Copy, Clone, PartialEq, Eq)]
enum Slot {
    P,
    P2,
    B,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Outcome {
    Ok,
    Failed,
    Unavailable,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Account {
    provider: Provider,
    slot: Slot,
    id: String,
    visible: bool,
    pinned: bool,
    checked: Option<String>,
    result: Outcome,
    short: Option<f64>,
    week: Option<f64>,
    short_reset: Option<String>,
    week_reset: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Summary {
    schema: u8,
    source: Source,
    exported_at: String,
    cadence_seconds: u16,
    accounts: Vec<Account>,
}

fn instant(value: &str) -> Option<i64> {
    let time = chrono::DateTime::parse_from_rfc3339(value).ok()?;
    let normalized = time
        .with_timezone(&chrono::Utc)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    (normalized == value).then_some(time.timestamp_millis())
}

fn valid(summary: &Summary) -> bool {
    let Some(stamp) = instant(&summary.exported_at) else {
        return false;
    };
    if summary.schema != 1
        || !(1..=3600).contains(&summary.cadence_seconds)
        || summary.accounts.len() > 3
    {
        return false;
    }
    for (index, account) in summary.accounts.iter().enumerate() {
        if account.id.len() != 64
            || !account
                .id
                .bytes()
                .all(|c| c.is_ascii_digit() || matches!(c, b'a'..=b'f'))
            || summary.accounts[..index]
                .iter()
                .any(|a| a.id == account.id || a.slot == account.slot)
            || [account.short, account.week]
                .into_iter()
                .flatten()
                .any(|v| !(0.0..=100.0).contains(&v))
            || [&account.short_reset, &account.week_reset]
                .into_iter()
                .flatten()
                .any(|v| instant(v).is_none())
        {
            return false;
        }
        if let Some(ref checked) = account.checked {
            if !matches!(instant(checked), Some(t) if t <= stamp) {
                return false;
            }
        } else if matches!(account.result, Outcome::Ok)
            || account.short.is_some()
            || account.week.is_some()
        {
            return false;
        }
    }
    true
}

static WRITE: Mutex<()> = Mutex::new(());

fn publish(directory: &Path, summary: &Summary) -> Result<(), ()> {
    if !valid(summary) {
        return Err(());
    }
    let _guard = WRITE.lock().map_err(|_| ())?;
    let target = directory.join("codeburn.json");
    let temporary = directory.join(format!(".codeburn-{}.tmp", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| ())?;
    let attempt = (|| {
        serde_json::to_writer(&mut file, summary).map_err(|_| ())?;
        file.flush().map_err(|_| ())?;
        file.sync_all().map_err(|_| ())?;
        drop(file);
        std::fs::rename(&temporary, &target).map_err(|_| ())
    })();
    if attempt.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    attempt
}

pub(crate) const EXPORT_FLAG: &str = "CODEBURN_MISSION_CONTROL_EXPORT";

fn opted_in(override_value: Option<&std::ffi::OsStr>, saved: Option<&serde_json::Value>) -> bool {
    match override_value {
        Some(value) => value == "1",
        None => saved.and_then(serde_json::Value::as_bool) == Some(true),
    }
}

/// Keep the opt-in local to this Windows tray. A process override wins over
/// the saved preference, including an explicit "0" for a disabled launch.
pub(crate) fn enabled() -> bool {
    cfg!(windows)
        && opted_in(
            std::env::var_os(EXPORT_FLAG).as_deref(),
            crate::settings::read().get("missionControlExport"),
        )
}

#[tauri::command]
pub(crate) async fn publish_mission_capacity(
    window: tauri::WebviewWindow,
    summary: Summary,
) -> Result<(), ()> {
    if window.label() != crate::dock::DOCK_LABEL || !enabled() {
        return Ok(());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut path = dirs::data_local_dir().ok_or(())?;
        #[cfg(windows)]
        if !matches!(path.components().next(), Some(std::path::Component::Prefix(p))
            if matches!(p.kind(), std::path::Prefix::Disk(_)))
        {
            return Err(());
        }
        // Only use the collector's existing directory. Never accept a WebView path.
        for name in ["Envesko", "Mission Control", "exports"] {
            path.push(name);
            let info = path.symlink_metadata().map_err(|_| ())?;
            if !info.is_dir() || info.is_symlink() {
                return Err(());
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if info.file_attributes() & 0x400 != 0 {
                    return Err(());
                }
            }
        }
        publish(&path, &summary)
    })
    .await
    .map_err(|_| ())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_an_explicit_tray_opt_in_enables_the_export() {
        use std::ffi::OsStr;
        let yes = serde_json::json!(true);
        assert!(!opted_in(None, None));
        assert!(!opted_in(None, Some(&serde_json::json!("true"))));
        assert!(opted_in(None, Some(&yes)));
        assert!(!opted_in(Some(OsStr::new("0")), Some(&yes)));
        assert!(opted_in(Some(OsStr::new("1")), None));
    }

    #[test]
    fn invalid_rows_leave_the_last_complete_summary_in_place() {
        let dir = std::env::temp_dir().join(format!("codeburn-mc-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let file = dir.join("codeburn.json");
        let mut input = serde_json::json!({
            "schema": 1, "source": "CodeBurn", "cadenceSeconds": 120,
            "exportedAt": "2026-12-14T10:00:00.000Z",
            "accounts": [{
                "provider": "codex", "slot": "P", "id": "a".repeat(64),
                "visible": true, "pinned": false, "checked": "2026-12-14T09:59:59.000Z",
                "result": "ok", "short": 75.0, "week": 60.0, "shortReset": null, "weekReset": null
            }]
        });
        let mut summary: Summary = serde_json::from_value(input.clone()).unwrap();
        publish(&dir, &summary).unwrap();
        summary.accounts[0].visible = false;
        publish(&dir, &summary).unwrap();
        let saved = fs::read(&file).unwrap();
        let current: Summary = serde_json::from_slice(&saved).unwrap();
        assert!(!current.accounts[0].visible);
        summary.accounts[0].short = Some(101.0);
        assert!(publish(&dir, &summary).is_err());
        assert_eq!(fs::read(&file).unwrap(), saved);
        input["accounts"][0]["path"] = serde_json::json!("not for export");
        assert!(serde_json::from_value::<Summary>(input).is_err());
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
