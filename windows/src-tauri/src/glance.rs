//! The slice of the menubar payload the Capacity Dock's glance bubble draws: the sessions
//! running right now and today's totals. The counterpart of the mac's
//! `AppStore.capacityDockLiveSessions` and `AppStore.capacityDockToday`, which read the
//! payload the app already holds.
//!
//! The dock lives in a window of its own with no payload of its own, and the popover's
//! `fetch_payload` already runs the CLI. So the answer is cached here as it goes past,
//! broadcast on `codeburn://glance`, and served to the dock through `dock_glance`; the dock
//! only ever spawns a CLI run of its own when nothing has been cached yet.

use serde::Serialize;
use serde_json::Value;
use std::sync::Mutex;

/// Today's totals, as the glance's Today strip needs them. Cache counts travel with them
/// because the payload carries them and a reader asking what today cost is the same reader
/// asking what it was spent on.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Today {
    pub cost: f64,
    pub calls: u64,
    pub sessions: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
}

/// What the dock is handed. Both halves are optional and mean different things when absent:
/// `live_sessions` absent is "the CLI never said", so the section hides rather than claiming
/// nothing is running; `today` absent is "no today payload has come back yet".
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Glance {
    /// The payload's `liveSessions` block, passed through untouched so a field the CLI grows
    /// reaches the page without a change here.
    pub live_sessions: Option<Value>,
    pub today: Option<Today>,
    /// Today's per-login split of each provider whose row carried one (Codex Personal /
    /// Business), keyed by provider id, so a ring that stands for one login can draw its own
    /// day. The rows hold resolved ids and labels only, passed through untouched.
    pub provider_accounts: Option<Value>,
    /// Today's per-provider activity, keyed by CLI provider id. The combined `today`
    /// block cannot keep one unread ring: Codex spend must not read as Cursor still
    /// being used. Cursor's ring also reads `cursor-agent`, which is the same
    /// subscription under the agent CLI and T3 Code.
    pub provider_today: Option<Value>,
}

fn number(block: &Value, key: &str) -> f64 {
    block.get(key).and_then(Value::as_f64).unwrap_or(0.0)
}

fn count(block: &Value, key: &str) -> u64 {
    let value = number(block, key);
    if value.is_finite() && value > 0.0 {
        value as u64
    } else {
        0
    }
}

/// The `liveSessions` block, or None when the payload carries none at all (a CLI older than
/// the block). An empty session list is an answer and is kept.
pub fn live_sessions_of(payload: &Value) -> Option<Value> {
    let block = payload.get("liveSessions")?;
    block.get("sessions")?.as_array()?;
    Some(block.clone())
}

pub fn today_of(payload: &Value) -> Option<Today> {
    let current = payload.get("current")?;
    Some(Today {
        cost: number(current, "cost"),
        calls: count(current, "calls"),
        sessions: count(current, "sessions"),
        input_tokens: count(current, "inputTokens"),
        output_tokens: count(current, "outputTokens"),
        cache_read_tokens: count(current, "cacheReadTokens"),
        cache_write_tokens: count(current, "cacheWriteTokens"),
    })
}

/// `current.providerDetails[].accounts` keyed by provider id, or None when no row carried a
/// split. The CLI only emits a split that names two accounts; one row is not a split.
pub fn provider_accounts_of(payload: &Value) -> Option<Value> {
    let details = payload.get("current")?.get("providerDetails")?.as_array()?;
    let mut split = serde_json::Map::new();
    for detail in details {
        let Some(id) = detail.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(rows) = detail.get("accounts").and_then(Value::as_array) else {
            continue;
        };
        if rows.len() > 1 {
            split.insert(id.to_string(), Value::Array(rows.clone()));
        }
    }
    if split.is_empty() {
        None
    } else {
        Some(Value::Object(split))
    }
}

/// Today's activity for each provider row, or None when the payload named none.
/// Idle $0 rows stay out: they are not a reason to keep an unread ring.
pub fn provider_today_of(payload: &Value) -> Option<Value> {
    let details = payload.get("current")?.get("providerDetails")?.as_array()?;
    let mut today = serde_json::Map::new();
    for detail in details {
        let Some(id) = detail.get("id").and_then(Value::as_str) else {
            continue;
        };
        let cost = number(detail, "cost");
        let calls = count(detail, "calls");
        let sessions = count(detail, "sessions");
        let has_usage = detail
            .get("hasUsage")
            .and_then(Value::as_bool)
            .unwrap_or(cost > 0.0 || calls > 0);
        if !has_usage && cost <= 0.0 && calls == 0 && sessions == 0 {
            continue;
        }
        today.insert(
            id.to_string(),
            serde_json::json!({
                "cost": cost,
                "calls": calls,
                "sessions": sessions,
                "hasUsage": has_usage,
            }),
        );
    }
    if today.is_empty() {
        None
    } else {
        Some(Value::Object(today))
    }
}

/// Whether this request is the one whose `current` block is today's. The popover fetches
/// several keys and only this one answers "what has today cost": a week's totals under a
/// heading that says Today would be a lie.
pub fn is_today_key(period: &str, provider: &str, days: &[String], scope: &str) -> bool {
    period == "today" && provider == "all" && scope == "local" && days.is_empty()
}

#[derive(Default)]
pub struct GlanceCache {
    inner: Mutex<Option<Glance>>,
}

impl GlanceCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Folds a payload into the cache and says whether anything moved, so a poll that
    /// answered the same thing does not wake the dock. Live sessions ride on every payload;
    /// today's totals only on the request that asked for today.
    pub fn record(&self, payload: &Value, is_today: bool) -> Option<Glance> {
        let mut guard = self.inner.lock().ok()?;
        let mut next = guard.clone().unwrap_or_default();
        if let Some(sessions) = live_sessions_of(payload) {
            next.live_sessions = Some(sessions);
        }
        if is_today {
            if let Some(today) = today_of(payload) {
                next.today = Some(today);
                // Read with today's totals and replaced with them, so a day that stopped
                // splitting drops yesterday's rows rather than keeping them.
                next.provider_accounts = provider_accounts_of(payload);
                next.provider_today = provider_today_of(payload);
            }
        }
        if guard.as_ref() == Some(&next) {
            return None;
        }
        *guard = Some(next.clone());
        Some(next)
    }

    pub fn snapshot(&self) -> Option<Glance> {
        self.inner.lock().ok().and_then(|guard| guard.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn payload(live: Option<Value>, cost: f64) -> Value {
        let mut value = json!({
            "current": {
                "cost": cost,
                "calls": 1513,
                "sessions": 6,
                "inputTokens": 135040,
                "outputTokens": 238270,
                "cacheReadTokens": 696179871,
                "cacheWriteTokens": 4866152,
            }
        });
        if let Some(live) = live {
            value["liveSessions"] = live;
        }
        value
    }

    fn live(count: usize) -> Value {
        let sessions: Vec<Value> = (0..count)
            .map(|index| json!({ "id": format!("s{index}"), "provider": "claude" }))
            .collect();
        json!({ "windowSeconds": 600, "sessions": sessions })
    }

    #[test]
    fn today_reads_every_total_the_strip_draws() {
        let today = today_of(&payload(None, 385.27)).unwrap();
        assert_eq!(today.cost, 385.27);
        assert_eq!(today.calls, 1513);
        assert_eq!(today.sessions, 6);
        assert_eq!(today.input_tokens, 135_040);
        assert_eq!(today.output_tokens, 238_270);
        assert_eq!(today.cache_read_tokens, 696_179_871);
        assert_eq!(today.cache_write_tokens, 4_866_152);
    }

    #[test]
    fn a_payload_without_the_block_reads_as_unknown_not_as_empty() {
        assert!(live_sessions_of(&payload(None, 1.0)).is_none());
        let empty = live_sessions_of(&payload(Some(live(0)), 1.0)).unwrap();
        assert_eq!(empty["sessions"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn only_the_today_key_may_write_todays_totals() {
        assert!(is_today_key("today", "all", &[], "local"));
        assert!(!is_today_key("week", "all", &[], "local"));
        assert!(!is_today_key("today", "claude", &[], "local"));
        assert!(!is_today_key("today", "all", &[], "combined"));
        assert!(!is_today_key(
            "today",
            "all",
            &["2026-09-01".to_string()],
            "local"
        ));
    }

    #[test]
    fn a_non_today_payload_still_carries_its_live_sessions() {
        let cache = GlanceCache::new();
        assert!(cache.record(&payload(Some(live(1)), 9.0), false).is_some());
        let snapshot = cache.snapshot().unwrap();
        assert!(snapshot.today.is_none());
        assert_eq!(snapshot.live_sessions.unwrap()["sessions"][0]["id"], "s0");
    }

    #[test]
    fn an_unchanged_answer_does_not_wake_the_dock() {
        let cache = GlanceCache::new();
        assert!(cache.record(&payload(Some(live(1)), 9.0), true).is_some());
        assert!(cache.record(&payload(Some(live(1)), 9.0), true).is_none());
        assert!(cache.record(&payload(Some(live(2)), 9.0), true).is_some());
        assert!(cache.record(&payload(Some(live(2)), 9.5), true).is_some());
    }

    fn split(payload: &mut Value, rows: Value) {
        payload["current"]["providerDetails"] = json!([
            { "id": "claude", "label": "Claude", "cost": 4.0 },
            { "id": "codex", "label": "Codex", "cost": 5.0, "accounts": rows },
        ]);
    }

    fn account(id: &str, cost: f64) -> Value {
        json!({ "id": id, "label": id, "cost": cost, "calls": 1, "sessions": 1 })
    }

    #[test]
    fn only_a_split_of_two_or_more_accounts_is_kept() {
        let mut two = payload(None, 9.0);
        split(&mut two, json!([account("personal", 3.0), account("business", 2.0)]));
        let accounts = provider_accounts_of(&two).unwrap();
        assert_eq!(accounts["codex"][1]["id"], "business");
        assert!(accounts.get("claude").is_none());

        let mut one = payload(None, 9.0);
        split(&mut one, json!([account("personal", 5.0)]));
        assert!(provider_accounts_of(&one).is_none());
        assert!(provider_accounts_of(&payload(None, 9.0)).is_none());
    }

    #[test]
    fn the_split_rides_with_todays_totals_and_leaves_with_them() {
        let cache = GlanceCache::new();
        let mut today = payload(None, 9.0);
        split(&mut today, json!([account("personal", 3.0), account("business", 2.0)]));
        let mut week = payload(None, 40.0);
        split(&mut week, json!([account("personal", 30.0), account("business", 10.0)]));

        cache.record(&today, true);
        // Another key's split is a different span, so it never replaces today's.
        assert!(cache.record(&week, false).is_none());
        let held = cache.snapshot().unwrap().provider_accounts.unwrap();
        assert_eq!(held["codex"][0]["cost"], 3.0);

        // A later today that no longer splits drops the rows instead of keeping stale ones.
        assert!(cache.record(&payload(None, 9.0), true).is_some());
        assert!(cache.snapshot().unwrap().provider_accounts.is_none());
    }

    #[test]
    fn today_keeps_each_provider_own_activity() {
        let mut today = payload(None, 9.0);
        today["current"]["providerDetails"] = json!([
            { "id": "claude", "cost": 4.0, "calls": 2, "sessions": 1, "hasUsage": true },
            { "id": "cursor-agent", "cost": 0.4, "calls": 3, "sessions": 1, "hasUsage": true },
            { "id": "cursor", "cost": 0.0, "calls": 0, "sessions": 0, "hasUsage": false },
        ]);
        let rows = provider_today_of(&today).unwrap();
        assert_eq!(rows["cursor-agent"]["calls"], 3);
        assert!(rows.get("cursor").is_none());

        let cache = GlanceCache::new();
        cache.record(&today, true);
        let held = cache.snapshot().unwrap().provider_today.unwrap();
        assert_eq!(held["claude"]["cost"], 4.0);

        let mut week = payload(None, 40.0);
        week["current"]["providerDetails"] = json!([
            { "id": "cursor-agent", "cost": 9.0, "calls": 20, "sessions": 4, "hasUsage": true },
        ]);
        assert!(cache.record(&week, false).is_none());
        assert_eq!(cache.snapshot().unwrap().provider_today.unwrap()["cursor-agent"]["calls"], 3);
    }

    #[test]
    fn a_later_payload_never_blanks_what_the_cache_already_holds() {
        let cache = GlanceCache::new();
        cache.record(&payload(Some(live(1)), 9.0), true);
        // A provider-scoped fetch from an older CLI: no block, and not today's numbers.
        assert!(cache.record(&payload(None, 3.0), false).is_none());
        let snapshot = cache.snapshot().unwrap();
        assert_eq!(snapshot.today.unwrap().cost, 9.0);
        assert!(snapshot.live_sessions.is_some());
    }
}
