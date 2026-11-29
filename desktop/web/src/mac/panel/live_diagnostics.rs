use super::diagnostics::{
    ActionKind, ActionOutcome, ConsoleKind, ConsoleObservation, DocumentId, HttpMethod, Limits,
    NetworkObservation, Origin, PageDiagnostics, PageId,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

const PENDING_REQUESTS: usize = 128;
const EVENT_BYTES: usize = 128 * 1024;
static NEXT_PAGE: AtomicU64 = AtomicU64::new(1);

struct Pending {
    origin: Origin,
    method: HttpMethod,
    started: Instant,
}

pub(super) struct LiveDiagnostics {
    state: PageDiagnostics,
    document: Option<DocumentId>,
    pending: HashMap<String, Pending>,
}

impl LiveDiagnostics {
    pub(super) fn new() -> Self {
        let page = PageId::new(NEXT_PAGE.fetch_add(1, Ordering::Relaxed));
        let mut state = PageDiagnostics::new(page, Limits::default());
        let document = state.begin_document(0).ok();
        Self {
            state,
            document,
            pending: HashMap::new(),
        }
    }

    pub(super) fn loaded(&mut self, generation: u32) {
        self.document = self.state.begin_document(u64::from(generation)).ok();
        self.pending.clear();
    }

    pub(super) fn close(&mut self) {
        self.state.close();
        self.document = None;
        self.pending.clear();
    }

    pub(super) fn console(
        &mut self,
        level: u32,
        source: Option<&str>,
        line: u32,
        message_bytes: usize,
    ) {
        let Some(document) = self.document else {
            return;
        };
        let _ = self.state.record_console(
            document,
            ConsoleObservation {
                level,
                kind: ConsoleKind::Message,
                source,
                line,
                column: 0,
                message_bytes,
                at_ms: now(),
            },
        );
    }

    pub(super) fn event(&mut self, method: &str, bytes: &[u8]) {
        if bytes.len() > EVENT_BYTES
            || !matches!(
                method,
                "Network.requestWillBeSent"
                    | "Network.responseReceived"
                    | "Network.loadingFailed"
                    | "Runtime.exceptionThrown"
            )
        {
            return;
        }
        let Ok(data) = serde_json::from_slice::<Value>(bytes) else {
            return;
        };
        let Some(document) = self.document else {
            return;
        };
        if method == "Runtime.exceptionThrown" {
            let details = &data["exceptionDetails"];
            let _ = self.state.record_console(
                document,
                ConsoleObservation {
                    level: 4,
                    kind: ConsoleKind::Exception,
                    source: details["url"].as_str(),
                    line: details["lineNumber"]
                        .as_u64()
                        .and_then(|l| l.try_into().ok())
                        .unwrap_or(0),
                    column: details["columnNumber"]
                        .as_u64()
                        .and_then(|c| c.try_into().ok())
                        .unwrap_or(0),
                    message_bytes: details["text"].as_str().map_or(0, str::len),
                    at_ms: now(),
                },
            );
            return;
        }
        let Some(id) = data["requestId"].as_str().filter(|id| id.len() <= 128) else {
            return;
        };
        if method == "Network.requestWillBeSent" {
            if self.pending.len() >= PENDING_REQUESTS && !self.pending.contains_key(id) {
                return;
            }
            let request = &data["request"];
            if let Some(origin) = request["url"].as_str().and_then(Origin::parse) {
                self.pending.insert(
                    id.to_owned(),
                    Pending {
                        origin,
                        method: HttpMethod::parse(request["method"].as_str().unwrap_or("")),
                        started: Instant::now(),
                    },
                );
            }
            return;
        }
        // A response from a request seen before this document committed is
        // never recorded in its successor's diagnostics.
        let Some(start) = self.pending.remove(id) else {
            return;
        };
        let failed = method == "Network.loadingFailed";
        let response = &data["response"];
        let _ = self.state.record_network(
            document,
            NetworkObservation {
                url: start.origin.as_str(),
                method: start.method.as_str(),
                status: response["status"].as_u64().and_then(|s| s.try_into().ok()),
                failed,
                error: data["errorText"].as_str(),
                resource_type: data["type"].as_str(),
                mime: response["mimeType"].as_str(),
                at_ms: now(),
                duration_ms: Some(
                    start
                        .started
                        .elapsed()
                        .as_millis()
                        .min(u128::from(u32::MAX)) as u64,
                ),
            },
        );
    }

    pub(super) fn record_action(
        &mut self,
        generation: u32,
        name: &str,
        started_at_ms: u64,
        status: &str,
    ) {
        let Some(document) = self
            .document
            .filter(|d| d.generation() == u64::from(generation))
        else {
            return;
        };
        let Ok(id) = self
            .state
            .start_action(document, ActionKind::from_name(name), started_at_ms)
        else {
            return;
        };
        let outcome = match status {
            "done" => ActionOutcome::Succeeded,
            "not_executed" => ActionOutcome::Failed,
            _ => ActionOutcome::Interrupted,
        };
        let _ = self.state.finish_action(document, id, outcome, None, now());
    }

    pub(super) fn snapshot(&self) -> Option<Value> {
        let snapshot = self.state.snapshot();
        if snapshot.closed || snapshot.document.is_none() {
            return None;
        }
        let console: Vec<_> = snapshot.console.iter().map(|entry| json!({
            "level":entry.level().as_str(),"kind":entry.kind().as_str(),
            "source":entry.source().map(Origin::as_str),"line":entry.line(),
            "column":entry.column(),"messageBytes":entry.message_bytes(),"atMs":entry.at_ms(),
        })).collect();
        let network: Vec<_> = snapshot.network.iter().map(|entry| json!({
            "origin":entry.origin().map(Origin::as_str),"method":entry.method().as_str(),
            "status":entry.status(),"failed":entry.failed(),"failure":entry.failure().map(|f| f.as_str()),
            "resource":entry.resource().as_str(),"mime":entry.mime().map(|m| m.as_str()),
            "atMs":entry.at_ms(),"durationMs":entry.duration_ms(),
        })).collect();
        let actions: Vec<_> = snapshot
            .actions
            .iter()
            .map(|entry| {
                json!({
                    "kind":entry.kind().as_str(),"status":entry.status().as_str(),
                    "startedAtMs":entry.started_at_ms(),"completedAtMs":entry.completed_at_ms(),
                })
            })
            .collect();
        Some(
            json!({"console":console,"network":network,"actions":actions,
            "dropped":{"console":snapshot.console_dropped,"network":snapshot.network_dropped,
                "actions":snapshot.actions_dropped}}),
        )
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
