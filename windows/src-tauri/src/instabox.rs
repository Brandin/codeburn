//! Optional infrastructure credits. Only the two read-only CLI commands below may
//! run, and neither raw output nor diagnostic text crosses the webview boundary.

use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::time::{timeout, Duration};

#[derive(Clone, Copy)]
pub enum Request<'a> {
    Usage(&'a str),
    Workspaces,
}

type Reply = Result<Value, &'static str>;

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 256
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn allowed(request: Request<'_>, prefs: &Map<String, Value>) -> bool {
    if prefs.get("enabled") != Some(&Value::Bool(true))
        || prefs.get("instaboxEnabled") != Some(&Value::Bool(true))
    {
        return false;
    }
    match request {
        Request::Workspaces => true,
        Request::Usage(id) => match prefs.get("instaboxWorkspace") {
            None => id.is_empty(),
            Some(saved) => saved.as_str() == Some(id) && (id.is_empty() || valid_id(id)),
        },
    }
}

// Use the native binary shipped by npm. Never search the working directory or
// run the Node/cmd shim, which can pick up an unrelated project's .nvmrc.
fn executable(roaming: &Path, arch: &str) -> Option<PathBuf> {
    if !roaming.is_absolute() {
        return None;
    }
    let file = match arch {
        "x86_64" => "instabox-windows-amd64.exe",
        "aarch64" => "instabox-windows-arm64.exe",
        _ => return None,
    };
    Some(roaming.join("npm/node_modules/instabox/cli").join(file))
}

pub async fn read(request: Request<'_>) -> Reply {
    let enabled = || cfg!(windows) && allowed(request, &crate::dock::read_prefs());
    if !enabled() {
        return Err("disabled");
    }
    let path = dirs::data_dir()
        .and_then(|dir| executable(&dir, std::env::consts::ARCH))
        .filter(|file| file.is_file())
        .ok_or("missing")?;
    let result = run(&path, request, Duration::from_secs(15)).await;
    if !enabled() {
        return Err("disabled");
    }
    result
}

async fn run(path: &Path, request: Request<'_>, limit: Duration) -> Reply {
    let mut cmd = Command::new(path);
    match request {
        Request::Workspaces => {
            cmd.args(["workspace", "ls", "--json"]);
        }
        Request::Usage(id) => {
            cmd.args(["usage", "--json"]);
            if !id.is_empty() {
                cmd.args(["--org", id]);
            }
        }
    }
    cmd.current_dir(path.parent().ok_or("missing")?)
        .env("INSTABOX_NO_UPDATE_CHECK", "1")
        .env_remove("INSTABOX_API_KEY")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let mut child = cmd.spawn().map_err(|_| "missing")?;
    let mut stdout = child.stdout.take().ok_or("unavailable")?.take(512 * 1024);
    let mut stderr = child.stderr.take().ok_or("unavailable")?.take(16 * 1024);
    let mut data = Vec::new();
    let mut diagnostic = Vec::new();
    // Bound the entire read, including both pipes and exit. Dropping the child
    // also stops a process blocked on output beyond the limits.
    let (status, _, _) = timeout(limit, async {
        tokio::try_join!(
            child.wait(),
            stdout.read_to_end(&mut data),
            stderr.read_to_end(&mut diagnostic)
        )
    })
    .await
    .map_err(|_| "timeout")?
    .map_err(|_| "unavailable")?;
    if !status.success() {
        let message = String::from_utf8_lossy(&diagnostic).to_ascii_lowercase();
        return Err(
            if [
                "instabox login",
                "not logged in",
                "unauthorized",
                "sign in",
                "401",
            ]
            .iter()
            .any(|text| message.contains(text))
            {
                "signin"
            } else if message.contains("not found") || message.contains("403") {
                "workspace"
            } else {
                "unavailable"
            },
        );
    }
    parse(
        request,
        &serde_json::from_slice(&data).map_err(|_| "empty")?,
    )
}

fn name(org: &Value) -> Option<&str> {
    org["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 512 && !s.chars().any(char::is_control))
}

fn timestamp(value: &Value) -> Option<i64> {
    // Includes Go's zero time for a workspace that hasn't been rated yet.
    let time = chrono::DateTime::parse_from_rfc3339(value.as_str()?)
        .ok()?
        .timestamp_millis();
    (time > 0).then_some(time)
}

fn parse(request: Request<'_>, report: &Value) -> Reply {
    match request {
        Request::Workspaces => {
            let orgs = report["orgs"].as_array().ok_or("empty")?;
            Ok(Value::Array(
                orgs.iter()
                    .filter_map(|org| {
                        let id = org["id"].as_str().filter(|id| valid_id(id))?;
                        Some(json!({ "id": id, "label": name(org)? }))
                    })
                    .collect(),
            ))
        }
        Request::Usage(id) => {
            let org = &report["org"];
            if !id.is_empty() && org["id"].as_str() != Some(id) {
                return Err("workspace");
            }
            let cost = &report["cost"];
            let mut result = Map::new();
            for key in [
                "creditsUSD",
                "allowanceUSD",
                "creditRemainingUSD",
                "costUSD",
                "runtimeUSD",
                "storageUSD",
                "egressUSD",
            ] {
                if let Some(amount) = cost[key].as_f64().filter(|n| *n >= 0.0) {
                    result.insert(key.into(), json!(amount));
                }
            }
            if result.is_empty() {
                return Err("empty");
            }
            result.insert("workspace".into(), json!(name(org)));
            for key in ["creditsExpireAt", "ratedUntil"] {
                result.insert(key.into(), json!(timestamp(&cost[key])));
            }
            Ok(Value::Object(result))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Request::{Usage, Workspaces};

    #[test]
    fn requires_both_opt_ins_and_the_saved_workspace() {
        let mut prefs = Map::new();
        prefs.insert("enabled".into(), json!(true));
        assert!(!allowed(Usage(""), &prefs));
        assert!(!allowed(Workspaces, &prefs));
        prefs.insert("instaboxEnabled".into(), json!(true));
        assert!(allowed(Workspaces, &prefs));
        assert!(allowed(Usage(""), &prefs));
        prefs.insert("instaboxWorkspace".into(), json!("org_test"));
        assert!(!allowed(Usage(""), &prefs));
        assert!(!allowed(Usage("org_previous"), &prefs));
        assert!(allowed(Usage("org_test"), &prefs));
        for bad in ["--help", "org with spaces", "x&y", "x\ny"] {
            prefs.insert("instaboxWorkspace".into(), json!(bad));
            assert!(!allowed(Usage(bad), &prefs));
        }
        prefs.insert("enabled".into(), json!(false));
        assert!(!allowed(Workspaces, &prefs));
    }

    #[test]
    fn returns_only_picker_fields_and_verifies_usage_identity() {
        let org = json!({"id":"org_test", "name":"Test Lab", "createdAt":"private"});
        let list = json!({"orgs":[org, {"id":"--help","name":"Bad"}, {}]});
        assert_eq!(
            parse(Workspaces, &list).unwrap(),
            json!([{"id":"org_test","label":"Test Lab"}])
        );
        let report = json!({
            "org":org, "private":"omit",
            "cost":{"creditsUSD":42.25, "creditsExpireAt":"2030-01-01T00:00:00Z",
                    "allowanceUSD":20, "creditRemainingUSD":3, "costUSD":17,
                    "runtimeUSD":14, "storageUSD":2, "egressUSD":1,
                    "ratedUntil":"2029-12-31T23:00:00Z", "remainingUSD":500}
        });
        assert_eq!(parse(Usage("org_other"), &report), Err("workspace"));
        assert_eq!(
            parse(Usage("org_test"), &report).unwrap(),
            json!({
                "workspace":"Test Lab", "creditsUSD":42.25, "creditsExpireAt":1893456000000_i64,
                "allowanceUSD":20.0, "creditRemainingUSD":3.0, "costUSD":17.0,
                "runtimeUSD":14.0, "storageUSD":2.0, "egressUSD":1.0, "ratedUntil":1893452400000_i64
            })
        );
    }

    #[test]
    fn distinguishes_a_zero_balance_from_missing_data_and_go_zero_time() {
        for cost in [
            Value::Null,
            json!({}),
            json!({"creditsUSD":null,"remainingUSD":45}),
        ] {
            assert_eq!(parse(Usage(""), &json!({"cost":cost})), Err("empty"));
        }
        let report = json!({"cost":{"creditsUSD":0, "creditsExpireAt":null,
            "ratedUntil":"0001-01-01T00:00:00Z", "allowanceUSD":"unavailable"}});
        assert_eq!(
            parse(Usage(""), &report).unwrap(),
            json!({
                "workspace":null, "creditsUSD":0.0, "creditsExpireAt":null, "ratedUntil":null
            })
        );
    }

    #[test]
    fn resolves_only_the_native_npm_binary() {
        let base = std::env::temp_dir();
        for (arch, file) in [
            ("x86_64", "instabox-windows-amd64.exe"),
            ("aarch64", "instabox-windows-arm64.exe"),
        ] {
            assert_eq!(
                executable(&base, arch).unwrap(),
                base.join("npm/node_modules/instabox/cli").join(file)
            );
        }
        assert!(executable(Path::new("relative"), "x86_64").is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_the_two_argv_shapes_with_bounded_sanitized_failures() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("codeburn-instabox-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("fixture cli");
        std::fs::write(&path, r#"#!/bin/sh
[ "$INSTABOX_NO_UPDATE_CHECK" = 1 ] && [ -z "$INSTABOX_API_KEY" ] && [ -f "./fixture cli" ] || exit 1
case "$*" in
  'usage --json') echo '{"cost":{"creditsUSD":0}}' ;;
  'usage --json --org org_test') echo '{"org":{"id":"org_test"},"cost":{"costUSD":9}}' ;;
  'workspace ls --json') echo '{"orgs":[]}' ;;
  'usage --json --org slow') exec sleep 10 ;;
  *) echo 'private detail: run instabox login' >&2; exit 1 ;;
esac
"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let limit = Duration::from_secs(2);
        assert_eq!(
            run(&path, Usage(""), limit).await.unwrap()["creditsUSD"],
            0.0
        );
        assert_eq!(
            run(&path, Usage("org_test"), limit).await.unwrap()["costUSD"],
            9.0
        );
        assert_eq!(run(&path, Workspaces, limit).await.unwrap(), json!([]));
        assert_eq!(run(&path, Usage("signed_out"), limit).await, Err("signin"));
        assert_eq!(
            run(&path, Usage("slow"), Duration::from_millis(100)).await,
            Err("timeout")
        );
        std::fs::remove_file(path).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}
