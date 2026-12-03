//! The reliability core: a supervised sync loop.
//!
//! Replaces `client.sync(...)`, which had two fatal properties in the
//! previous generation:
//!
//! 1. Any sync error terminated the process ("sync terminated: ..."), so a
//!    single transient network blip crash-looped the bot.
//! 2. A single sync iteration could park forever (~49 hours once) with no
//!    deadline of our own around it.
//!
//! This loop calls `sync_once` directly, beats the liveness
//! [`Heartbeat`] on every turn, retries transient errors with capped
//! exponential backoff, and only returns for genuinely fatal conditions
//! (invalid token) where a process restart — and the startup re-login path —
//! is the correct recovery.
//!
//! Deliberately NO tokio timeout wraps `sync_once`: matrix-sdk persists the
//! sync token as soon as the response is received, BEFORE event handlers
//! run. A timeout firing mid-processing therefore advances the token past
//! events whose handlers never ran — those messages are lost forever (this
//! shipped once as a silent relay stall: the loop looked alive, health said
//! "ok", and incoming events were being skipped). Stall protection is the
//! OS-thread [`courier_core::watchdog`]: if an iteration genuinely hangs,
//! the heartbeat goes stale, the process exits, the container restarts it,
//! and the relay startup backfill (driven by the delivery ledger) replays
//! what was missed — nothing is silently dropped.

use core::time::Duration;
use std::sync::Arc;

use matrix_sdk::{Client, RoomState, config::SyncSettings, ruma::api::error::ErrorKind};
use tracing::{error, info, warn};

use crate::bridges::{self, PushDecision};

use courier_core::{
    bound::bounded,
    health::RelayHealth,
    supervise::Backoff,
    watchdog::{Heartbeat, is_stalled},
};

/// Runtime knobs for the sync loop. All values come from CLI flags/env with
/// safe defaults; see `Args`.
#[derive(Debug, Clone, Copy)]
pub struct EngineConfig {
    /// Long-poll timeout passed to the server.
    pub sync_timeout: Duration,
}

/// Outcome of one sync iteration, factored out for testability.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IterationOutcome {
    /// Sync succeeded; keep going immediately.
    Success,
    /// Transient failure; sleep with backoff and keep going.
    Transient,
    /// Unrecoverable (e.g. invalid token); exit so the restart + re-login
    /// path can heal the session.
    Fatal,
}

/// What the loop does next for a given outcome.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoopAction {
    /// Continue immediately.
    Continue,
    /// Sleep for the given delay, then continue.
    Sleep(Duration),
    /// Return an error from the loop.
    Exit,
}

/// Pure decision function: one bad iteration must never end the loop unless
/// it is fatal.
#[must_use]
pub fn next_action(outcome: IterationOutcome, backoff: &mut Backoff) -> LoopAction {
    match outcome {
        IterationOutcome::Success => {
            backoff.reset();
            LoopAction::Continue
        }
        IterationOutcome::Transient => LoopAction::Sleep(backoff.next_delay()),
        IterationOutcome::Fatal => LoopAction::Exit,
    }
}

/// Classify a sync error. Only authentication death is fatal: everything
/// else (network, server 5xx, rate limits, parse noise) is worth retrying
/// forever — the bot must ride out homeserver and ISP outages.
#[must_use]
pub fn classify_sync_error(error: &matrix_sdk::Error) -> IterationOutcome {
    match error.client_api_error_kind() {
        Some(ErrorKind::UnknownToken(_)) => IterationOutcome::Fatal,
        _ => IterationOutcome::Transient,
    }
}

/// Run the supervised sync loop. Only returns on fatal errors.
///
/// # Errors
///
/// Returns an error when the session token is rejected by the homeserver;
/// the caller should exit so the container restart re-login path recovers.
pub async fn run(
    client: &Client,
    config: EngineConfig,
    heartbeat: Heartbeat,
    synced: Heartbeat,
) -> anyhow::Result<()> {
    let settings = SyncSettings::new().timeout(config.sync_timeout);
    let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_mins(1));
    let mut consecutive_failures: u64 = 0;

    info!(
        sync_timeout_secs = config.sync_timeout.as_secs(),
        "Sync engine starting (no per-iteration timeout; OS watchdog covers stalls)"
    );

    loop {
        heartbeat.beat();

        // No tokio timeout here — see the module docs. Cancelling sync_once
        // mid-processing loses events because the sync token is persisted
        // before handlers run. A genuinely hung iteration stops the
        // heartbeat and the OS-thread watchdog restarts the process instead.
        let outcome = match client.sync_once(settings.clone()).await {
            Ok(_response) => IterationOutcome::Success,
            Err(e) => {
                let outcome = classify_sync_error(&e);
                match outcome {
                    IterationOutcome::Fatal => {
                        error!(error = %e, "Fatal sync error (auth); exiting for restart + re-login");
                    }
                    IterationOutcome::Success | IterationOutcome::Transient => {
                        consecutive_failures += 1;
                        warn!(
                            error = %e,
                            consecutive_failures,
                            "Transient sync error; will retry with backoff"
                        );
                    }
                }
                outcome
            }
        };

        if outcome == IterationOutcome::Success {
            synced.beat();
            if consecutive_failures > 0 {
                info!(after_failures = consecutive_failures, "Sync recovered");
            }
            consecutive_failures = 0;
        }

        match next_action(outcome, &mut backoff) {
            LoopAction::Continue => {}
            LoopAction::Sleep(delay) => tokio::time::sleep(delay).await,
            LoopAction::Exit => {
                return Err(anyhow::anyhow!(
                    "sync loop exited: session token rejected by homeserver"
                ));
            }
        }
    }
}

/// Periodically log per-leg relay health so a dead leg is loudly visible in
/// the logs (and in anything scraping them) even when nobody runs `!diag`.
pub async fn health_reporter(health: Arc<RelayHealth>, interval: Duration) {
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick fires immediately; skip it so startup logs stay clean.
    ticker.tick().await;
    loop {
        ticker.tick().await;
        let report = health.report();
        if report.is_empty() {
            info!("Relay health: no relay traffic yet");
            continue;
        }
        for leg in &report {
            if leg.healthy {
                info!(leg = %leg.summary(), "Relay health");
            } else {
                error!(leg = %leg.summary(), "Relay health: LEG IS DEAD — messages are NOT being delivered");
            }
        }
    }
}

/// Interval between Uptime Kuma pushes. Half the monitor's 120s window, so
/// one lost push does not flip it.
const KUMA_PUSH_INTERVAL: Duration = Duration::from_secs(30);

/// Deadline for one Uptime Kuma push request.
const KUMA_PUSH_TIMEOUT: Duration = Duration::from_secs(10);

/// Whether the Kuma push is due: `synced` was beaten within `max_age`.
/// An unbeaten heartbeat (no sync has succeeded yet) is never due.
fn kuma_push_due(synced: &Heartbeat, max_age: Duration) -> bool {
    !is_stalled(synced.age(), max_age)
}

fn relay_push_decision(
    sync_fresh: bool,
    bridge_check: Option<Result<(), String>>,
    health: &RelayHealth,
    room_state: impl Fn(&str) -> Option<RoomState>,
) -> PushDecision {
    let decision = bridges::decide(sync_fresh, bridge_check);
    if decision != PushDecision::Up {
        return decision;
    }
    let mut problems = Vec::new();
    for leg in health.report() {
        if room_state(&leg.room) != Some(RoomState::Joined) {
            problems.push(format!("{}: not joined", leg.room));
        }
        if leg.consecutive_failures > 0 {
            problems.push(format!(
                "{}: unresolved send failures ({})",
                leg.room, leg.consecutive_failures
            ));
        }
    }
    if problems.is_empty() {
        PushDecision::Up
    } else {
        PushDecision::Down(problems.join("; "))
    }
}

/// The push URL with `status`/`msg` set (replacing any already in it).
fn push_url(base: &str, down_msg: Option<&str>) -> Option<reqwest::Url> {
    let mut url = reqwest::Url::parse(base).ok()?;
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(k, _)| k != "status" && k != "msg")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let (status, msg) = down_msg.map_or(("up", "OK"), |m| ("down", m));
    url.query_pairs_mut()
        .clear()
        .extend_pairs(kept)
        .append_pair("status", status)
        .append_pair("msg", msg);
    Some(url)
}

/// Fetch Beeper bridge state and check the required bridges. Any failure to
/// learn the state is `Err` (down), never a silent pass.
async fn bridge_status(
    http: &reqwest::Client,
    client: &Client,
    required: &[String],
) -> Result<(), String> {
    let token = client
        .access_token()
        .ok_or_else(|| "bridge state unknown".to_owned())?;
    let fetch = async {
        http.get(bridges::WHOAMI_URL)
            .bearer_auth(token)
            .send()
            .await?
            .error_for_status()?
            .json::<serde_json::Value>()
            .await
            .map_err(reqwest::Error::without_url)
    };
    match bounded("beeper whoami", bridges::WHOAMI_TIMEOUT, fetch).await {
        Ok(v) => bridges::check_bridges(required, &v),
        Err(e) => {
            warn!(error = %e, "Beeper whoami failed");
            Err("bridge state unknown".to_owned())
        }
    }
}

/// Push to an Uptime Kuma push monitor every [`KUMA_PUSH_INTERVAL`] while
/// the last successful sync is no older than `max_age`. `synced` must be
/// beaten only on success: the main heartbeat also beats on failing turns.
/// Skipping a push (rather than sending `down`) lets Kuma's own timeout flag
/// the bot, which also covers a dead process. When `required_bridges` is
/// non-empty, the push is `down` (with the reason) unless each of those
/// Beeper bridges has a connected login. Registered relay rooms must be
/// joined, and every leg must be free of unresolved send failures.
pub async fn kuma_pusher(
    url: String,
    synced: Heartbeat,
    max_age: Duration,
    client: Client,
    required_bridges: Vec<String>,
    health: Arc<RelayHealth>,
) {
    let http = reqwest::Client::new();
    let mut ticker = tokio::time::interval(KUMA_PUSH_INTERVAL);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    // The first tick fires immediately, before any sync can have completed.
    ticker.tick().await;
    loop {
        ticker.tick().await;
        let fresh = kuma_push_due(&synced, max_age);
        let bridge_check = if fresh && !required_bridges.is_empty() {
            Some(bridge_status(&http, &client, &required_bridges).await)
        } else {
            None
        };
        let decision = relay_push_decision(fresh, bridge_check, &health, |room| {
            let room_id = matrix_sdk::ruma::RoomId::parse(room).ok()?;
            client.get_room(&room_id).map(|room| room.state())
        });
        let down_msg = match decision {
            PushDecision::Skip => {
                warn!("Kuma push skipped: no successful sync recently");
                continue;
            }
            PushDecision::Up => None,
            PushDecision::Down(msg) => {
                warn!(reason = %msg, "Kuma push reporting down");
                Some(msg)
            }
        };
        let Some(target) = push_url(&url, down_msg.as_deref()) else {
            warn!("Kuma push URL is invalid");
            continue;
        };
        let push = async {
            http.get(target)
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(reqwest::Error::without_url)
        };
        if let Err(e) = bounded("kuma push", KUMA_PUSH_TIMEOUT, push).await {
            warn!(error = %e, "Kuma push failed");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transient_errors_backoff_and_never_exit() {
        let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_secs(8));
        // A long run of bad iterations only ever sleeps, never exits.
        let mut delays = Vec::new();
        for _ in 0..6 {
            match next_action(IterationOutcome::Transient, &mut backoff) {
                LoopAction::Sleep(d) => delays.push(d.as_secs()),
                LoopAction::Continue | LoopAction::Exit => {
                    panic!("transient must map to Sleep")
                }
            }
        }
        assert_eq!(delays, vec![1, 2, 4, 8, 8, 8], "exponential, capped");
    }

    #[test]
    fn success_resets_backoff() {
        let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_mins(1));
        let _ = next_action(IterationOutcome::Transient, &mut backoff);
        let _ = next_action(IterationOutcome::Transient, &mut backoff);
        assert_eq!(
            next_action(IterationOutcome::Success, &mut backoff),
            LoopAction::Continue
        );
        // Next transient starts from the minimum again.
        assert_eq!(
            next_action(IterationOutcome::Transient, &mut backoff),
            LoopAction::Sleep(Duration::from_secs(1))
        );
    }

    /// Beeper's hungryserv reports a room the account left with a `timeline` that has no
    /// `events`. Stock ruma rejects that, failing every sync from a token before the
    /// leave; the workspace `[patch.crates-io]` ruma-client-api must accept it.
    #[test]
    fn left_room_timeline_without_events_deserializes() {
        use matrix_sdk::ruma::api::client::sync::sync_events::v3::LeftRoom;

        let left: LeftRoom = serde_json::from_str(
            r#"{"state":{"events":[{"type":"m.room.member","state_key":"@b:hs","sender":"@b:hs","event_id":"$e","origin_server_ts":1,"content":{"membership":"leave"}}]},"timeline":{}}"#,
        )
        .expect("hungryserv left-room shape must deserialize");
        assert!(left.timeline.events.is_empty());
        assert!(!left.timeline.limited);
    }

    #[test]
    fn fatal_exits() {
        let mut backoff = Backoff::new(Duration::from_secs(1), Duration::from_mins(1));
        assert_eq!(
            next_action(IterationOutcome::Fatal, &mut backoff),
            LoopAction::Exit
        );
    }

    #[test]
    fn kuma_push_waits_for_first_sync_and_stops_after_expiry() {
        let max_age = Duration::from_millis(50);
        let synced = Heartbeat::unbeaten();
        assert!(!kuma_push_due(&synced, max_age), "never synced");
        synced.beat();
        assert!(kuma_push_due(&synced, max_age), "after first success");
        std::thread::sleep(Duration::from_millis(80));
        assert!(!kuma_push_due(&synced, max_age), "after expiry");
    }

    #[test]
    fn push_url_replaces_status_and_msg() {
        let u = push_url(
            "https://k.example/api/push/tok?status=up&msg=OK&ping=",
            None,
        )
        .unwrap();
        assert_eq!(u.query(), Some("ping=&status=up&msg=OK"));
        let u = push_url(
            "https://k.example/api/push/tok?status=up&msg=OK",
            Some("a b"),
        )
        .unwrap();
        assert_eq!(u.query(), Some("status=down&msg=a+b"));
    }

    #[test]
    fn mapped_rooms_must_be_joined_even_without_traffic() {
        let health = RelayHealth::new();
        health.register("!mapped:hs");
        for state in [
            Some(RoomState::Left),
            Some(RoomState::Invited),
            Some(RoomState::Banned),
            Some(RoomState::Knocked),
            None,
        ] {
            let decision = relay_push_decision(true, Some(Ok(())), &health, |_| state);
            assert_eq!(
                decision,
                PushDecision::Down("!mapped:hs: not joined".into())
            );
        }
        assert_eq!(
            relay_push_decision(true, None, &health, |_| Some(RoomState::Joined)),
            PushDecision::Up
        );
    }

    #[test]
    fn send_failure_stays_down_until_that_leg_succeeds() {
        let health = RelayHealth::new();
        health.register("!a:hs");
        health.register("!b:hs");
        let joined = |_: &str| Some(RoomState::Joined);
        health.record_failure("!a:hs", "send failed");
        health.record_success("!b:hs");
        for _ in 0..2 {
            let decision = relay_push_decision(true, None, &health, joined);
            assert_eq!(
                decision,
                PushDecision::Down("!a:hs: unresolved send failures (1)".into())
            );
            let PushDecision::Down(msg) = decision else {
                unreachable!()
            };
            let url = push_url("https://k.example/api/push/test", Some(&msg)).unwrap();
            assert!(
                url.query_pairs()
                    .any(|(key, value)| key == "status" && value == "down")
            );
        }
        health.record_success("!a:hs");
        assert_eq!(
            relay_push_decision(true, None, &health, joined),
            PushDecision::Up
        );
    }

    #[test]
    fn relay_health_preserves_sync_and_bridge_gates() {
        let health = RelayHealth::new();
        health.register("!a:hs");
        health.record_failure("!a:hs", "send failed");
        assert_eq!(
            relay_push_decision(false, None, &health, |_| None),
            PushDecision::Skip
        );
        health.record_success("!a:hs");
        assert_eq!(
            relay_push_decision(
                true,
                Some(Err("bridge state unknown".into())),
                &health,
                |_| Some(RoomState::Joined)
            ),
            PushDecision::Down("bridge state unknown".into())
        );
        assert_eq!(
            relay_push_decision(true, None, &RelayHealth::new(), |_| None),
            PushDecision::Up
        );
    }
}
