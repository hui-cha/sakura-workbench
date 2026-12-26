use crate::{
    ApiError, App, error,
    opencode::Data,
    validate_id,
    workspaces::{ModelChoice, directory},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::{Mutex, watch},
    time::timeout,
};

#[derive(Clone, Default)]
pub struct Loops(Arc<Mutex<BTreeMap<String, Entry>>>);

struct Entry {
    view: LoopView,
    settings: Arc<Settings>,
    stop: watch::Sender<bool>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoopView {
    id: String,
    session_id: String,
    goal: String,
    status: &'static str,
    note: String,
    round: u64,
    max_rounds: Option<u64>,
    history: Vec<Decision>,
}

struct Settings {
    goal: String,
    completion: String,
    interval: Duration,
    deadline: Option<Instant>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Start {
    id: String,
    directory: String,
    model: Option<ModelChoice>,
    goal: String,
    completion: String,
    interval_seconds: u64,
    max_rounds: Option<u64>,
    max_minutes: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "decision", rename_all = "snake_case", deny_unknown_fields)]
enum Decision {
    Continue { summary: String, next: String },
    Done { summary: String },
    NeedsInput { summary: String, question: String },
}

type LoopId = Path<String>;

pub(crate) async fn list(State(state): State<App>) -> Json<Vec<LoopView>> {
    Json(
        state
            .loops
            .0
            .lock()
            .await
            .values()
            .rev()
            .map(|entry| entry.view.clone())
            .collect(),
    )
}

pub(crate) async fn start(
    State(state): State<App>,
    Json(input): Json<Start>,
) -> Result<Json<LoopView>, ApiError> {
    validate_id(&input.id, "ses_loop_")?;
    if input.goal.trim().is_empty()
        || input.goal.len() > 4000
        || input.completion.trim().is_empty()
        || input.completion.len() > 2000
        || !(5..=3600).contains(&input.interval_seconds)
        || input
            .max_rounds
            .is_some_and(|rounds| !(1..=20).contains(&rounds))
        || input
            .max_minutes
            .is_some_and(|minutes| !(1..=120).contains(&minutes))
    {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "请填写目标和完成条件，并检查轮数、时间和间隔上限",
        ));
    }
    let directory = directory(Some(&input.directory)).await?;
    let mut loops = state.loops.0.lock().await;
    if let Some(entry) = loops.get(&input.id) {
        return Ok(Json(entry.view.clone()));
    }
    if loops.len() >= 100 {
        return Err(error(
            StatusCode::CONFLICT,
            "本次工作台启动已记录 100 个 Loop",
        ));
    }
    let id = input.id;
    let view = LoopView {
        id: id.clone(),
        session_id: id.clone(),
        goal: input.goal.clone(),
        status: "starting",
        note: String::new(),
        round: 0,
        max_rounds: input.max_rounds,
        history: Vec::new(),
    };
    let settings = Arc::new(Settings {
        goal: input.goal,
        completion: input.completion,
        interval: Duration::from_secs(input.interval_seconds),
        deadline: input
            .max_minutes
            .map(|minutes| Instant::now() + Duration::from_secs(minutes * 60)),
    });
    let (stop, receiver) = watch::channel(false);
    loops.insert(
        id.clone(),
        Entry {
            view: view.clone(),
            settings: settings.clone(),
            stop,
        },
    );
    drop(loops);
    tokio::spawn(async move {
        let title: String = settings.goal.chars().take(48).collect();
        let created = state.client.post_json::<Data<Value>>("/api/session", json!({
            "id":id, "title":format!("Loop · {title}"), "location":{"directory":directory}, "model":input.model,
        })).await;
        match created {
            Ok(_) => {
                state.changed.notify_one();
                run(state, id, settings, receiver, "开始第一轮。".into()).await;
            }
            Err(message) => set_status(&state, &id, "failed", message).await,
        }
    });
    Ok(Json(view))
}

pub(crate) async fn stop(
    State(state): State<App>,
    Path(id): LoopId,
) -> Result<StatusCode, ApiError> {
    let mut loops = state.loops.0.lock().await;
    let entry = loops.get_mut(&id).ok_or_else(not_found)?;
    match entry.view.status {
        "starting" | "running" | "waiting" | "interval" => {
            entry.view.status = "stopping";
            entry.view.note.clear();
            entry.stop.send_replace(true);
        }
        "needs_input" => {
            entry.view.status = "stopped";
            entry.view.note.clear();
        }
        _ => {}
    }
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
pub(crate) struct Answer {
    text: String,
}

pub(crate) async fn resume(
    State(state): State<App>,
    Path(id): LoopId,
    Json(answer): Json<Answer>,
) -> Result<StatusCode, ApiError> {
    if answer.text.trim().is_empty() || answer.text.len() > 4000 {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "请输入补充信息（最多 4 KB）",
        ));
    }
    let mut loops = state.loops.0.lock().await;
    let entry = loops.get_mut(&id).ok_or_else(not_found)?;
    if entry.view.status != "needs_input"
        || entry
            .view
            .max_rounds
            .is_some_and(|max| entry.view.round >= max)
        || entry
            .settings
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
    {
        return Err(error(
            StatusCode::CONFLICT,
            "此 Loop 当前不能继续，可能已达到轮数或时间上限",
        ));
    }
    entry.view.status = "starting";
    entry.view.note.clear();
    let settings = entry.settings.clone();
    let receiver = entry.stop.subscribe();
    drop(loops);
    tokio::spawn(run(
        state,
        id,
        settings,
        receiver,
        format!("用户补充：\n{}", answer.text),
    ));
    Ok(StatusCode::NO_CONTENT)
}

fn not_found() -> ApiError {
    error(StatusCode::NOT_FOUND, "找不到这个 Loop")
}

async fn set_status(state: &App, id: &str, status: &'static str, note: String) {
    let mut loops = state.loops.0.lock().await;
    let view = &mut loops.get_mut(id).unwrap().view;
    view.status = status;
    view.note = note;
}

async fn run(
    state: App,
    id: String,
    settings: Arc<Settings>,
    mut stop: watch::Receiver<bool>,
    mut next: String,
) {
    let prefix = format!("/api/session/{id}");
    loop {
        let round = {
            let mut loops = state.loops.0.lock().await;
            let entry = loops.get_mut(&id).unwrap();
            if *stop.borrow() {
                entry.view.status = "stopped";
                return;
            }
            if settings
                .deadline
                .is_some_and(|deadline| Instant::now() >= deadline)
                || entry
                    .view
                    .max_rounds
                    .is_some_and(|max| entry.view.round >= max)
            {
                entry.view.status = "limit";
                entry.view.note = "已达到时间或轮数上限。".into();
                return;
            }
            entry.view.round += 1;
            entry.view.status = "running";
            entry.view.note.clear();
            entry.view.round
        };
        let message_id = format!("msg_{}_r{round}", id.trim_start_matches("ses_"));
        let prompt = format!(
            r#"这是同一目标的第 {round} 轮。完成本轮工作后，先简述进展，再在回复末尾单独输出一个 ```json 代码块，且只使用以下三个 JSON 对象之一：
{{"decision":"continue","summary":"本轮进展及继续理由","next":"下一轮具体任务"}}
{{"decision":"done","summary":"完成情况及理由"}}
{{"decision":"needs_input","summary":"当前进展","question":"需要用户回答的问题"}}
没有充分依据时请求用户补充，不要自行扩大任务目标。下一轮由工作台安排，不要自己启动循环。

总目标：{}
完成条件：{}
本轮任务：{}"#,
            settings.goal, settings.completion, next
        );
        // Don't abort an in-flight submission: once it returns, interruption can target the same session.
        let submitted = state
            .client
            .post(
                &format!("{prefix}/prompt"),
                json!({"id":message_id,"text":prompt,"delivery":"queue","resume":true}),
            )
            .await;
        state.changed.notify_one();
        let observed = if let Err(message) = submitted {
            Err(message)
        } else if let Some(deadline) = settings.deadline {
            match timeout(
                deadline.saturating_duration_since(Instant::now()),
                observe(&state, &id, &message_id, &mut stop),
            )
            .await
            {
                Ok(result) => result,
                Err(_) => Ok(None),
            }
        } else {
            observe(&state, &id, &message_id, &mut stop).await
        };
        let stopped = *stop.borrow();
        let expired = settings
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline);
        if stopped || expired {
            // If submission is still queued, remove that input before interrupting the active execution.
            let recalled = state.client.recall(&id, &message_id).await;
            let interrupted = state.client.interrupt(&id).await;
            let note = match (recalled, interrupted) {
                (Ok(_), Ok(_)) if expired && !stopped => "已达到最长运行时间。".into(),
                (Ok(_), Ok(_)) => "已停止，不再安排下一轮。".into(),
                (recall, interrupt) => format!(
                    "已停止调度；未能确认当前轮次停止：{}",
                    recall.err().or(interrupt.err()).unwrap_or_default()
                ),
            };
            set_status(&state, &id, if stopped { "stopped" } else { "limit" }, note).await;
            state.changed.notify_one();
            return;
        }
        let decision = match observed {
            Ok(Some(decision)) => decision,
            Ok(None) => continue,
            Err(message) => {
                set_status(&state, &id, "failed", message).await;
                return;
            }
        };
        {
            let mut loops = state.loops.0.lock().await;
            let view = &mut loops.get_mut(&id).unwrap().view;
            view.history.push(decision.clone());
            if *stop.borrow() {
                view.status = "stopped";
                return;
            }
            match decision {
                Decision::Done { .. } => {
                    view.status = "done";
                    return;
                }
                _ if view.max_rounds.is_some_and(|max| round >= max) => {
                    view.status = "limit";
                    view.note = "已达到最多轮数。".into();
                    return;
                }
                Decision::NeedsInput { question, .. } => {
                    view.status = "needs_input";
                    view.note = question;
                    return;
                }
                Decision::Continue { next: plan, .. } => {
                    next = plan;
                    view.status = "interval";
                    view.note = format!("{} 秒后继续。", settings.interval.as_secs());
                }
            }
        }
        let wait = settings.deadline.map_or(settings.interval, |deadline| {
            settings
                .interval
                .min(deadline.saturating_duration_since(Instant::now()))
        });
        tokio::select! {
            _ = stop.changed() => {},
            _ = tokio::time::sleep(wait) => {},
        }
    }
}

async fn observe(
    state: &App,
    id: &str,
    message_id: &str,
    stop: &mut watch::Receiver<bool>,
) -> Result<Option<Decision>, String> {
    let prefix = format!("/api/session/{id}");
    let history = format!("{prefix}/message?limit=100&order=desc");
    let permissions = format!("{prefix}/permission");
    let forms = format!("{prefix}/form");
    loop {
        tokio::select! {
            _ = stop.changed() => return Ok(None),
            _ = tokio::time::sleep(Duration::from_secs(1)) => {},
        }
        let (messages, permissions, forms, active) = tokio::join!(
            state.client.get::<Data<Vec<Value>>>(&history),
            state.client.get::<Data<Vec<Value>>>(&permissions),
            state.client.get::<Data<Vec<Value>>>(&forms),
            state
                .client
                .get::<Data<HashMap<String, Value>>>("/api/session/active"),
        );
        let messages = messages?.data;
        let waiting = !permissions?.data.is_empty() || !forms?.data.is_empty();
        if !waiting
            && !active?.data.contains_key(id)
            && let Some(decision) = completed_turn(&messages, message_id)?
        {
            return Ok(Some(decision));
        }
        let mut loops = state.loops.0.lock().await;
        if !*stop.borrow() {
            let view = &mut loops.get_mut(id).unwrap().view;
            view.status = if waiting { "waiting" } else { "running" };
            view.note = if waiting {
                "请打开对应会话处理授权或表单。".into()
            } else {
                String::new()
            };
        }
    }
}

fn completed_turn(messages: &[Value], message_id: &str) -> Result<Option<Decision>, String> {
    let Some(text) = completed_turn_text(messages, message_id)? else {
        return Ok(None);
    };
    let invalid = || "模型没有返回有效的 Loop 决定，已停止自动继续。".to_owned();
    let payload = json_reply(&text);
    if payload.len() > 6000 {
        return Err(invalid());
    }
    let decision: Decision = serde_json::from_str(payload).map_err(|_| invalid())?;
    let valid = |text: &str| !text.trim().is_empty() && text.len() <= 4000;
    let valid_fields = match &decision {
        Decision::Continue { summary, next } => valid(summary) && valid(next),
        Decision::Done { summary } => valid(summary),
        Decision::NeedsInput { summary, question } => valid(summary) && valid(question),
    };
    if !valid_fields {
        return Err(invalid());
    }
    Ok(Some(decision))
}

pub(crate) fn completed_turn_text(
    messages: &[Value],
    message_id: &str,
) -> Result<Option<String>, String> {
    completed_turn_replies(messages, message_id)
        .map(|replies| replies.map(|replies| replies.into_iter().next().unwrap_or_default()))
}

pub(crate) fn completed_turn_replies(
    messages: &[Value],
    message_id: &str,
) -> Result<Option<Vec<String>>, String> {
    let Some(user) = messages
        .iter()
        .position(|message| message["id"] == message_id && message["type"] == "user")
    else {
        return Ok(None);
    };
    let turn = &messages[..user];
    if turn.iter().any(|message| message["type"] == "user") {
        return Err("发现另一条用户消息，已停止自动继续。".into());
    }
    let Some(idle) = turn.iter().find(|message| message["type"] == "idle") else {
        return Ok(None);
    };
    if idle["outcome"] != "succeeded" {
        return Err(format!(
            "本轮未成功结束：{}",
            idle["outcome"].as_str().unwrap_or("未知状态")
        ));
    }
    let replies = turn
        .iter()
        .filter(|message| message["type"] == "assistant")
        .filter_map(|message| {
            let parts = message["content"].as_array()?;
            let text = parts
                .iter()
                .filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            (!text.trim().is_empty()).then_some(text)
        })
        .collect();
    Ok(Some(replies))
}

pub(crate) fn json_reply(text: &str) -> &str {
    let text = text.trim();
    text.strip_suffix("```")
        .and_then(|text| text.rsplit_once("```json\n"))
        .map(|(_, payload)| payload.trim())
        .unwrap_or(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_requested_successful_turn_can_continue() {
        let mut messages = vec![
            json!({"type":"idle","outcome":"succeeded"}),
            json!({"type":"assistant","content":[{"type":"text","text":"本轮有进展。\n```json\n{\"decision\":\"continue\",\"summary\":\"完成第一步\",\"next\":\"检查第二步\"}\n```"}]}),
            json!({"type":"user","id":"msg_current"}),
        ];
        assert!(completed_turn(&messages, "msg_old").unwrap().is_none());
        assert!(matches!(
            completed_turn(&messages, "msg_current"),
            Ok(Some(Decision::Continue { .. }))
        ));
        messages[0]["outcome"] = json!("interrupted");
        assert!(completed_turn(&messages, "msg_current").is_err());
        messages[0]["outcome"] = json!("succeeded");
        messages[1]["content"][0]["text"] =
            json!("{\"decision\":\"continue\",\"summary\":\"yes\",\"next\":\"\"}");
        assert!(completed_turn(&messages, "msg_current").is_err());
        messages.insert(0, json!({"type":"user","id":"msg_unrelated"}));
        assert!(completed_turn(&messages, "msg_current").is_err());
    }
}
