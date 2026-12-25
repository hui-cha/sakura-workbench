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
use chrono::{DateTime, Days, LocalResult, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{Mutex, Notify};

#[derive(Clone)]
pub struct Schedules {
    path: PathBuf,
    tasks: Arc<Mutex<BTreeMap<String, Task>>>,
    changed: Arc<Notify>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Cadence {
    Once,
    Daily,
    Weekly,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Input {
    id: String,
    name: String,
    directory: String,
    model: Option<ModelChoice>,
    prompt: String,
    cadence: Cadence,
    start: NaiveDateTime,
    tz: Tz,
}

#[derive(Clone, Deserialize, Serialize)]
struct Task {
    input: Input,
    next: Option<DateTime<Utc>>,
    paused: bool,
    pending: bool,
    last: Option<DateTime<Utc>>,
    outcome: Option<String>,
    note: Option<String>,
}

impl Task {
    fn session_id(&self) -> Option<String> {
        Some(format!("ses_{}_{}", self.input.id, self.last?.timestamp()))
    }

    fn view(&self) -> Value {
        json!({
            "id":self.input.id, "name":self.input.name, "directory":self.input.directory,
            "trigger":{"type":"local", "cadence":self.input.cadence, "start":self.input.start,
                "startAt":local_time(self.input.tz, self.input.start).map(|time| time.timestamp_millis())},
            "tz":self.input.tz, "status":if self.paused { "paused" } else if self.next.is_none() && !self.pending { "done" } else { "active" },
            "running":self.pending, "nextDueAt":self.next.filter(|_| !self.paused).map(|t| t.timestamp_millis()),
            "lastRunAt":self.last.map(|t| t.timestamp_millis()), "lastOutcome":self.outcome,
            "sessionId":self.session_id(), "note":self.note, "local":true,
            "canResume": !matches!(self.input.cadence,Cadence::Once) || self.next.is_some_and(|time| time > Utc::now()),
        })
    }
}

impl Schedules {
    pub(crate) async fn open(port: u16) -> std::io::Result<Self> {
        let root = crate::data_dir()?;
        let path = root.join(format!("schedules-{port}.json"));
        let tasks = match tokio::fs::read(&path).await {
            Ok(data) => serde_json::from_slice(&data)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error),
        };
        Ok(Self {
            path,
            tasks: Arc::new(Mutex::new(tasks)),
            changed: Arc::default(),
        })
    }

    async fn save(&self, tasks: &BTreeMap<String, Task>) -> std::io::Result<()> {
        tokio::fs::create_dir_all(self.path.parent().unwrap()).await?;
        let temporary = self.path.with_extension("tmp");
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temporary).await?;
        use tokio::io::AsyncWriteExt;
        file.write_all(&serde_json::to_vec(tasks)?).await?;
        file.sync_all().await?;
        drop(file);
        tokio::fs::rename(temporary, &self.path).await
    }

    pub(crate) async fn list(&self) -> Vec<Value> {
        self.tasks.lock().await.values().map(Task::view).collect()
    }
}

fn local_time(tz: Tz, time: NaiveDateTime) -> Option<DateTime<Utc>> {
    match tz.from_local_datetime(&time) {
        LocalResult::Single(time) | LocalResult::Ambiguous(time, _) => {
            Some(time.with_timezone(&Utc))
        }
        LocalResult::None => None,
    }
}

fn next_after(input: &Input, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let step = match input.cadence {
        Cadence::Once => return local_time(input.tz, input.start).filter(|time| *time > after),
        Cadence::Daily => 1,
        Cadence::Weekly => 7,
    };
    let days = (after.with_timezone(&input.tz).date_naive() - input.start.date())
        .num_days()
        .max(0);
    let mut date = input
        .start
        .date()
        .checked_add_days(Days::new((days / step * step) as u64))?;
    loop {
        if let Some(time) =
            local_time(input.tz, date.and_time(input.start.time())).filter(|time| *time > after)
        {
            return Some(time);
        }
        date = date.checked_add_days(Days::new(step as u64))?;
    }
}

fn storage_error(cause: std::io::Error) -> ApiError {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("无法保存定时任务：{cause}"),
    )
}

pub(crate) async fn create(
    State(state): State<App>,
    Json(mut input): Json<Input>,
) -> Result<Json<Value>, ApiError> {
    validate_id(&input.id, "sched_")?;
    if input.id.len() > 64
        || input.name.trim().is_empty()
        || input.name.len() > 240
        || input.prompt.trim().is_empty()
        || input.prompt.len() > 16000
    {
        return Err(error(StatusCode::BAD_REQUEST, "请填写任务名称和任务内容"));
    }
    let schedules = &state.schedules;
    let mut tasks = schedules.tasks.lock().await;
    if let Some(task) = tasks.get(&input.id) {
        return Ok(Json(task.view()));
    }
    input.directory = directory(Some(&input.directory))
        .await?
        .to_string_lossy()
        .into_owned();
    let first = local_time(input.tz, input.start)
        .filter(|time| *time > Utc::now())
        .ok_or_else(|| {
            error(
                StatusCode::BAD_REQUEST,
                "请选择一个有效的未来时间（夏令时跳过的时间不可用）",
            )
        })?;
    let task = Task {
        input,
        next: Some(first),
        paused: false,
        pending: false,
        last: None,
        outcome: None,
        note: None,
    };
    let view = task.view();
    let mut updated = tasks.clone();
    updated.insert(task.input.id.clone(), task);
    schedules.save(&updated).await.map_err(storage_error)?;
    *tasks = updated;
    schedules.changed.notify_one();
    Ok(Json(view))
}

#[derive(Deserialize)]
pub(crate) struct Pause {
    paused: bool,
}

pub(crate) async fn pause(
    State(state): State<App>,
    Path(id): Path<String>,
    Json(body): Json<Pause>,
) -> Result<Json<Value>, ApiError> {
    let schedules = &state.schedules;
    let mut tasks = schedules.tasks.lock().await;
    let mut updated = tasks.clone();
    let task = updated
        .get_mut(&id)
        .ok_or_else(|| error(StatusCode::NOT_FOUND, "找不到定时任务"))?;
    task.paused = body.paused;
    if !body.paused && task.next.is_some_and(|time| time <= Utc::now()) {
        task.next = next_after(&task.input, Utc::now());
    }
    let view = task.view();
    schedules.save(&updated).await.map_err(storage_error)?;
    *tasks = updated;
    schedules.changed.notify_one();
    Ok(Json(view))
}

pub(crate) async fn run(state: App) {
    let started = Utc::now();
    loop {
        if let Err(error) = tick(&state, started).await {
            eprintln!("定时任务：{error}");
        }
        tokio::select! {
            _ = state.schedules.changed.notified() => {},
            _ = tokio::time::sleep(Duration::from_secs(2)) => {},
        }
    }
}

async fn tick(state: &App, started: DateTime<Utc>) -> std::io::Result<()> {
    let schedules = &state.schedules;
    let tasks = schedules.tasks.lock().await.clone();
    if tasks.values().any(|task| task.pending)
        && let Ok(active) = state
            .client
            .get::<Data<HashMap<String, Value>>>("/api/session/active")
            .await
    {
        for (id, task) in tasks.iter().filter(|(_, task)| task.pending) {
            let Some(session) = task.session_id() else {
                continue;
            };
            if active.data.contains_key(&session) {
                continue;
            }
            let prefix = format!("/api/session/{session}");
            let path = format!("{prefix}/message?limit=1&order=desc");
            let inbox = format!("{prefix}/inbox");
            let (messages, inbox) = tokio::join!(
                state.client.get::<Data<Vec<Value>>>(&path),
                state.client.get::<Data<Vec<Value>>>(&inbox)
            );
            if let (Ok(messages), Ok(inbox)) = (&messages, &inbox) {
                if !inbox.data.is_empty() {
                    continue;
                }
                if let Some(idle) = messages
                    .data
                    .first()
                    .filter(|message| message["type"] == "idle")
                {
                    let outcome = if idle["outcome"] == "succeeded" {
                        "succeeded"
                    } else {
                        "failed"
                    };
                    finish(schedules, id, outcome, None, false).await?;
                    continue;
                }
            }
            if task
                .last
                .is_some_and(|last| Utc::now() - last > chrono::TimeDelta::minutes(2))
            {
                finish(
                    schedules,
                    id,
                    "failed",
                    Some("无法确认上一轮是否已投递，已暂停后续调度。".into()),
                    true,
                )
                .await?;
            }
        }
    }
    for id in tasks.keys() {
        let mut current = schedules.tasks.lock().await;
        let now = Utc::now();
        let task = &current[id];
        let Some(due) = task.next.filter(|due| !task.paused && *due <= now) else {
            continue;
        };
        let mut updated = current.clone();
        let task = updated.get_mut(id).unwrap();
        task.next = next_after(&task.input, now);
        let launch = !task.pending && due >= started && now - due <= chrono::TimeDelta::seconds(30);
        if launch {
            task.pending = true;
            task.last = Some(due);
            task.outcome = Some("fired".into());
            task.note = None;
        } else {
            task.note = Some(
                if task.pending {
                    "上次运行尚未结束，已跳过本次触发。"
                } else {
                    "已跳过错过的触发时间。"
                }
                .into(),
            );
        }
        let task = task.clone();
        schedules.save(&updated).await?;
        *current = updated;
        drop(current);
        if launch && let Err(message) = dispatch(state, &task).await {
            // Submission can time out after OpenCode has accepted it. Keep the
            // recorded run pending until the next ticks reconcile its session.
            eprintln!("定时任务 {id} 投递结果待确认：{message}");
        }
    }
    Ok(())
}

async fn dispatch(state: &App, task: &Task) -> Result<(), String> {
    let id = task.session_id().unwrap();
    let _: Data<Value> = state.client.post_json("/api/session", json!({
        "id":id, "title":format!("定时 · {}", task.input.name), "location":{"directory":task.input.directory}, "model":task.input.model,
    })).await?;
    let result = state.client.post(&format!("/api/session/{id}/prompt"), json!({
        "id":format!("msg_{}", &id[4..]), "text":task.input.prompt, "delivery":"queue", "resume":true,
    })).await;
    state.changed.notify_one();
    result
}

async fn finish(
    schedules: &Schedules,
    id: &str,
    outcome: &str,
    note: Option<String>,
    pause: bool,
) -> std::io::Result<()> {
    let mut current = schedules.tasks.lock().await;
    let mut updated = current.clone();
    let task = updated.get_mut(id).unwrap();
    task.pending = false;
    task.paused |= pause;
    task.outcome = Some(outcome.into());
    if note.is_some() {
        task.note = note;
    }
    schedules.save(&updated).await?;
    *current = updated;
    Ok(())
}
