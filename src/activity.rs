use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Command,
    sync::watch,
    time::{sleep, timeout},
};

const TYPES: &[&str] = &[
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.step.started",
    "session.reasoning.started",
    "session.reasoning.ended",
    "session.text.started",
    "session.text.ended",
    "session.tool.input.started",
    "session.tool.success",
    "session.tool.failed",
    "session.retry.scheduled",
    "session.inbox.delivered",
    "session.inbox.enqueued",
    "session.inbox.cancelled",
    "session.inbox.delivery.changed",
    "permission.asked",
    "permission.replied",
    "form.created",
    "form.replied",
    "form.cancelled",
    "experimental.job.updated",
];
const UPDATE_LIMIT: usize = 100;

#[derive(Clone, Default, Serialize)]
pub struct Activity {
    pub connected: bool,
    pub sessions: HashMap<String, Phase>,
    replies: VecDeque<ReplyNotice>,
    #[serde(skip)]
    pub updates: VecDeque<ExecutionNotice>,
    #[serde(skip)]
    pub update_warning: Option<String>,
    inbox_revision: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReplyNotice {
    id: String,
    session_id: String,
    created: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionNotice {
    id: String,
    session_id: String,
    created: u64,
    outcome: ExecutionOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<crate::opencode::ExecutionError>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum ExecutionOutcome {
    Succeeded,
    Failed,
}

#[derive(Clone, Default, Serialize)]
pub struct Phase {
    kind: &'static str,
    tools: HashMap<String, String>,
    #[serde(skip)]
    updated: u64,
    #[serde(skip)]
    has_reply: bool,
}

impl Activity {
    pub async fn open(path: &Path) -> Self {
        let updates = match tokio::fs::read(path).await {
            Ok(data) => {
                serde_json::from_slice::<VecDeque<ExecutionNotice>>(&data).map_err(io::Error::from)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(VecDeque::new()),
            Err(error) => Err(error),
        };
        match updates {
            Ok(mut updates) => {
                updates.drain(..updates.len().saturating_sub(UPDATE_LIMIT));
                Self {
                    updates,
                    ..Self::default()
                }
            }
            Err(error) => Self {
                update_warning: Some(format!("历史提醒读取失败：{error}")),
                ..Self::default()
            },
        }
    }

    fn record_update(&mut self, event: &Value) -> bool {
        let outcome = match event["type"].as_str() {
            Some("session.execution.succeeded") => ExecutionOutcome::Succeeded,
            Some("session.execution.failed") => ExecutionOutcome::Failed,
            _ => return false,
        };
        let (Some(id), Some(session_id), Some(created)) = (
            event["id"].as_str(),
            event["data"]["sessionID"].as_str(),
            event["created"].as_u64(),
        ) else {
            return false;
        };
        if self.updates.iter().any(|entry| entry.id == id) {
            return false;
        }
        self.updates.push_back(ExecutionNotice {
            id: id.to_owned(),
            session_id: session_id.to_owned(),
            created,
            outcome,
            error: crate::opencode::ExecutionError::from_upstream(&event["data"]["error"]),
        });
        if self.updates.len() > UPDATE_LIMIT {
            self.updates.pop_front();
        }
        true
    }

    fn apply(&mut self, event: &Value) -> bool {
        let kind = event["type"].as_str().unwrap_or_default();
        if kind == "server.connected" {
            self.connected = true;
            return true;
        }
        let data = &event["data"];
        if kind.starts_with("session.inbox.") {
            self.inbox_revision += 1;
            return true;
        }
        if !kind.starts_with("session.") {
            return false;
        }
        let Some(id) = data["sessionID"].as_str() else {
            return false;
        };
        let created = event["created"].as_u64().unwrap_or_default();
        let tool_id = data["id"].as_str().unwrap_or_default();
        let phase = self.sessions.entry(id.to_owned()).or_default();
        phase.updated = created;
        match kind {
            "session.execution.started" | "session.step.started" => {
                phase.tools.clear();
                phase.kind = "model";
                if kind == "session.execution.started" {
                    phase.has_reply = false;
                }
            }
            "session.reasoning.started" => phase.kind = "reasoning",
            "session.text.started" => phase.kind = "writing",
            "session.text.ended" | "session.reasoning.ended" => {
                phase.kind = "model";
                if kind == "session.text.ended" {
                    phase.has_reply = true;
                }
            }
            "session.retry.scheduled" => phase.kind = "retry",
            "session.tool.input.started" => {
                let name = data["name"].as_str().unwrap_or("tool");
                phase.tools.insert(tool_id.to_owned(), name.to_owned());
                phase.kind = "model";
            }
            "session.tool.success" | "session.tool.failed" => {
                phase.tools.remove(tool_id);
            }
            "session.execution.succeeded"
            | "session.execution.failed"
            | "session.execution.interrupted" => {
                if kind == "session.execution.succeeded"
                    && phase.has_reply
                    && let Some(event_id) = event["id"].as_str()
                {
                    self.replies.push_back(ReplyNotice {
                        id: event_id.to_owned(),
                        session_id: id.to_owned(),
                        created,
                    });
                    if self.replies.len() > 32 {
                        self.replies.pop_front();
                    }
                }
                self.sessions.remove(id);
            }
            _ => return false,
        }
        if self.sessions.len() > 500
            && let Some(oldest) = self
                .sessions
                .iter()
                .min_by_key(|(_, phase)| phase.updated)
                .map(|(id, _)| id.clone())
        {
            self.sessions.remove(&oldest);
        }
        true
    }
}

async fn save_updates(path: &Path, updates: &VecDeque<ExecutionNotice>) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let temporary = path.with_extension("tmp");
    let mut options = tokio::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options.open(&temporary).await?;
    file.write_all(&serde_json::to_vec(updates)?).await?;
    file.sync_all().await?;
    drop(file);
    tokio::fs::rename(temporary, path).await
}

pub async fn listen(
    state: watch::Sender<Activity>,
    changed: std::sync::Arc<tokio::sync::Notify>,
    updates_path: PathBuf,
) {
    let query = TYPES
        .iter()
        .map(|kind| format!("types={kind}"))
        .collect::<Vec<_>>()
        .join("&");
    let path = format!("/api/event?{query}");
    loop {
        if let Ok(mut child) = Command::new("opencode")
            .args(["api", "get", &path])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            && let Some(stdout) = child.stdout.take()
        {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Ok(Some(line))) = timeout(Duration::from_secs(45), lines.next_line()).await
            {
                let Some(data) = line.strip_prefix("data:") else {
                    continue;
                };
                let Ok(event) = serde_json::from_str::<Value>(data.trim_start()) else {
                    continue;
                };
                let mut updates = None;
                state.send_if_modified(|activity| {
                    if activity.record_update(&event) {
                        updates = Some(activity.updates.clone());
                    }
                    activity.apply(&event) || updates.is_some()
                });
                if let Some(updates) = updates {
                    let warning = save_updates(&updates_path, &updates)
                        .await
                        .err()
                        .map(|error| format!("历史提醒保存失败：{error}"));
                    state.send_if_modified(|activity| {
                        if activity.update_warning == warning {
                            return false;
                        }
                        activity.update_warning = warning;
                        true
                    });
                }
                let kind = event["type"].as_str().unwrap_or_default();
                if kind.starts_with("session.execution.")
                    || kind.starts_with("permission.")
                    || kind.starts_with("form.")
                    || matches!(kind, "experimental.job.updated" | "server.connected")
                {
                    changed.notify_one();
                }
            }
        }
        state.send_modify(|activity| {
            activity.connected = false;
            activity.sessions.clear();
        });
        changed.notify_one();
        sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn inbox_records_only_distinct_terminal_outcomes_and_limits_history() {
        let mut activity = Activity::default();
        let event = |id: String, kind: &str| json!({"id":id, "type":kind, "created":100, "data":{"sessionID":"ses_example"}});
        for kind in [
            "server.connected",
            "session.retry.scheduled",
            "session.execution.interrupted",
        ] {
            assert!(!activity.record_update(&event(kind.to_owned(), kind)));
        }
        let mut failure = event("failure".to_owned(), "session.execution.failed");
        failure["data"]["error"] = json!({"type":"ProviderError", "status":429, "message":"Rate limited", "response":{"body":"raw response"}});
        assert!(activity.record_update(&failure));
        assert!(!activity.record_update(&failure));
        assert_eq!(
            serde_json::to_value(&activity.updates[0]).unwrap()["error"],
            json!({"type":"ProviderError", "status":429, "message":"Rate limited"})
        );
        for index in 1..=UPDATE_LIMIT {
            assert!(
                activity.record_update(&event(index.to_string(), "session.execution.succeeded"))
            );
        }
        assert_eq!(activity.updates.len(), UPDATE_LIMIT);
        assert_eq!(activity.updates[0].id, "1");
        assert!(matches!(
            activity.updates[0].outcome,
            ExecutionOutcome::Succeeded
        ));
    }

    #[test]
    fn one_notice_per_successful_turn_with_text() {
        let mut activity = Activity::default();
        for (id, kind) in [
            ("a", "session.execution.succeeded"),
            ("b", "session.text.ended"),
            ("c", "session.text.ended"),
            ("d", "session.execution.succeeded"),
        ] {
            activity.apply(&json!({"id": id, "type": kind, "created": 100, "data": {"sessionID": "ses_example"}}));
        }
        assert_eq!(activity.replies.len(), 1);
        assert_eq!(activity.replies[0].id, "d");
    }

    #[test]
    fn tracks_concurrent_tools_until_each_finishes() {
        let mut activity = Activity::default();
        for (kind, id, name) in [
            ("session.tool.input.started", "a", "edit"),
            ("session.tool.input.started", "b", "bash"),
            ("session.tool.success", "a", ""),
        ] {
            assert!(activity.apply(
                &json!({"type": kind, "data": {"sessionID": "ses_example", "id": id, "name": name}})
            ));
        }
        assert_eq!(
            activity.sessions["ses_example"].tools,
            HashMap::from([("b".to_owned(), "bash".to_owned())])
        );
        activity.apply(
            &json!({"type": "session.execution.failed", "data": {"sessionID": "ses_example"}}),
        );
        assert!(activity.sessions.is_empty());
    }
}
