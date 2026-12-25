use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{process::Command, sync::Semaphore, task::JoinSet, time::timeout};

#[derive(Clone)]
pub struct Client(Arc<Semaphore>);

impl Default for Client {
    fn default() -> Self {
        Self(Arc::new(Semaphore::new(8)))
    }
}

#[derive(Deserialize)]
pub(crate) struct Data<T> {
    pub(crate) data: T,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct Skill {
    id: String,
    name: String,
    description: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ExecutionError {
    message: String,
    #[serde(rename = "type")]
    kind: String,
    status: Option<u16>,
}

impl ExecutionError {
    pub(crate) fn from_upstream(value: &Value) -> Option<Self> {
        let message = value["message"].as_str()?.trim();
        if message.is_empty() {
            return None;
        }
        Some(Self {
            message: message.chars().take(1000).collect(),
            kind: value["type"]
                .as_str()
                .unwrap_or_default()
                .chars()
                .take(100)
                .collect(),
            status: value["status"]
                .as_u64()
                .filter(|status| (100..=599).contains(status))
                .map(|status| status as u16),
        })
    }
}

const MESSAGE_PAGE_SIZE: usize = 50;

#[derive(Deserialize)]
struct MessagePage {
    data: Vec<Value>,
    #[serde(default)]
    cursor: MessageCursor,
}

#[derive(Default, Deserialize)]
struct MessageCursor {
    next: Option<String>,
}

impl MessagePage {
    fn display(self, session: &str) -> Value {
        // OpenCode also returns a cursor on partial pages.
        let older = self
            .cursor
            .next
            .filter(|_| self.data.len() == MESSAGE_PAGE_SIZE);
        let ids: Vec<_> = self
            .data
            .iter()
            .rev()
            .map(|message| &message["id"])
            .collect();
        let messages: Vec<_> = self
            .data
            .iter()
            .rev()
            .filter_map(|message| display_message(message, session))
            .collect();
        json!({"messages": messages, "messageIds": ids, "olderCursor": older})
    }
}

#[derive(Deserialize)]
struct Location {
    directory: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Session {
    id: String,
    #[serde(rename = "parentID")]
    parent_id: Option<String>,
    title: Option<String>,
    agent: Option<String>,
    outcome: Option<String>,
    model: Option<Model>,
    tokens: Option<Tokens>,
    location: Location,
    time: SessionTime,
}

#[derive(Deserialize)]
struct SessionTime {
    created: Option<u64>,
    updated: u64,
    busy: Option<u64>,
    idle: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Model {
    id: String,
    #[serde(rename = "providerID")]
    provider_id: String,
    variant: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Tokens {
    input: u64,
    output: u64,
    reasoning: u64,
    cache: CacheTokens,
}

#[derive(Clone, Deserialize, Serialize)]
struct CacheTokens {
    read: u64,
    write: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Job {
    #[serde(rename = "sessionID")]
    session_id: String,
    #[serde(rename = "childSessionID")]
    child_session_id: String,
    title: Option<String>,
    agent: String,
    status: String,
    time: JobTime,
}

#[derive(Deserialize)]
struct JobTime {
    started: u64,
    completed: Option<u64>,
}

#[derive(Deserialize)]
struct Pending {
    #[serde(rename = "sessionID")]
    session_id: String,
}

#[derive(Deserialize)]
struct Active {
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Default)]
struct Attention {
    permissions: HashSet<String>,
    forms: HashSet<String>,
    checked: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    updated_at: u64,
    warnings: Vec<String>,
    agents: Vec<AgentRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentRow {
    id: String,
    parent_id: Option<String>,
    title: String,
    agent: Option<String>,
    directory: Option<String>,
    updated_at: Option<u64>,
    created_at: Option<u64>,
    last_conversation_at: Option<u64>,
    started_at: Option<u64>,
    can_reply: bool,
    active_tools: Vec<Value>,
    model: Option<Model>,
    tokens: Option<Tokens>,
    status: &'static str,
    waiting_for: Vec<&'static str>,
}

impl Client {
    async fn sessions(&self) -> Result<HashMap<String, Session>, String> {
        #[derive(Deserialize)]
        struct Page {
            data: Vec<Session>,
            cursor: Cursor,
        }
        #[derive(Deserialize)]
        struct Cursor {
            next: Option<String>,
        }
        const PAGE_SIZE: usize = 1000;
        let mut path = format!("/api/session?archived=false&limit={PAGE_SIZE}");
        let mut sessions = HashMap::new();
        let mut cursors = HashSet::new();
        loop {
            let page: Page = self.get(&path).await?;
            sessions.extend(
                page.data
                    .into_iter()
                    .map(|session| (session.id.clone(), session)),
            );
            let Some(cursor) = page.cursor.next else {
                break;
            };
            if !cursors.insert(cursor.clone()) {
                return Err("OpenCode 返回了重复的会话分页游标".into());
            }
            path = format!("/api/session?cursor={}&limit={PAGE_SIZE}", encode(&cursor));
        }
        Ok(sessions)
    }
    pub(crate) async fn post_json<T: DeserializeOwned>(
        &self,
        path: &str,
        body: Value,
    ) -> Result<T, String> {
        let output = self.request("post", path, Some(body.to_string())).await?;
        serde_json::from_slice(&output)
            .map_err(|error| format!("无法解析 OpenCode API 响应（第 {} 行）", error.line()))
    }
    pub(crate) async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, String> {
        let output = self.request("get", path, None).await?;
        serde_json::from_slice(&output)
            .map_err(|error| format!("无法解析 OpenCode API 响应（第 {} 行）", error.line()))
    }

    pub(crate) async fn post(&self, path: &str, body: Value) -> Result<(), String> {
        self.request("post", path, Some(body.to_string()))
            .await
            .map(|_| ())
    }

    pub(crate) async fn patch(&self, path: &str, body: Value) -> Result<(), String> {
        self.request("patch", path, Some(body.to_string()))
            .await
            .map(|_| ())
    }

    pub(crate) async fn side_answer(&self, id: &str, prompt: String) -> Result<String, String> {
        // Keep long-running generations from consuming the slots used by polling and replies.
        static GENERATIONS: Semaphore = Semaphore::const_new(2);
        let _permit = GENERATIONS
            .try_acquire()
            .map_err(|_| "正在处理其他随口问，请稍后再试。")?;
        let body = json!({"prompt": prompt}).to_string();
        let output = Self::run_request(
            "post",
            &format!("/api/session/{id}/generate"),
            Some(body),
            Duration::from_secs(120),
        )
        .await
        .map_err(|(_, message)| message)?;
        #[derive(Deserialize)]
        struct Answer {
            text: String,
        }
        let answer: Data<Answer> =
            serde_json::from_slice(&output).map_err(|_| "无法解析随口问的回答")?;
        if answer.data.text.trim().is_empty() {
            return Err("模型没有返回文字回答，请重试。".into());
        }
        Ok(answer.data.text)
    }

    pub(crate) async fn skills(&self, id: &str) -> Result<Vec<Skill>, String> {
        let session: Data<Session> = self.get(&format!("/api/session/{id}")).await?;
        let path = format!(
            "/api/skill?location%5Bdirectory%5D={}",
            encode(&session.data.location.directory)
        );
        Ok(self.get::<Data<Vec<Skill>>>(&path).await?.data)
    }

    pub(crate) async fn supports_images(&self, id: &str) -> Result<bool, String> {
        let session: Data<Session> = self.get(&format!("/api/session/{id}")).await?;
        let location = format!(
            "?location%5Bdirectory%5D={}",
            encode(&session.data.location.directory)
        );
        let chosen = match session.data.model {
            Some(model) => {
                let catalog: Data<Vec<Value>> = self.get(&format!("/api/model{location}")).await?;
                catalog.data.into_iter().find(|entry| {
                    entry["id"] == model.id && entry["providerID"] == model.provider_id
                })
            }
            None => Some(
                self.get::<Data<Value>>(&format!("/api/model/default{location}"))
                    .await?
                    .data,
            ),
        };
        Ok(chosen.is_some_and(|model| {
            model["capabilities"]["input"]
                .as_array()
                .is_some_and(|inputs| inputs.iter().any(|input| input == "image"))
        }))
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<Vec<u8>, String> {
        self.request_tagged(method, path, body)
            .await
            .map_err(|(_, message)| message)
    }

    async fn request_tagged(
        &self,
        method: &str,
        path: &str,
        body: Option<String>,
    ) -> Result<Vec<u8>, (Option<String>, String)> {
        let _permit = self
            .0
            .acquire()
            .await
            .map_err(|error| (None, error.to_string()))?;
        Self::run_request(method, path, body, Duration::from_secs(5)).await
    }

    async fn run_request(
        method: &str,
        path: &str,
        body: Option<String>,
        deadline: Duration,
    ) -> Result<Vec<u8>, (Option<String>, String)> {
        let failure = |message: String| (None, message);
        let mut command = Command::new("opencode");
        command.args(["api", method, path]).kill_on_drop(true);
        if let Some(body) = body {
            command.args(["--data", &body]);
        }
        let output = timeout(deadline, command.output())
            .await
            .map_err(|_| failure("OpenCode API 请求超时".into()))?
            .map_err(|error| failure(format!("无法运行 opencode：{error}")))?;
        if !output.status.success() {
            let error = serde_json::from_slice::<Value>(&output.stdout).unwrap_or(Value::Null);
            let message = error["message"]
                .as_str()
                .or_else(|| error["error"]["message"].as_str())
                .or_else(|| error["_tag"].as_str());
            let stderr = String::from_utf8_lossy(&output.stderr);
            let status = stderr.lines().find_map(|line| {
                let code = line.strip_prefix("HTTP ")?.split_whitespace().next()?;
                code.parse::<u16>()
                    .ok()
                    .filter(|code| (100..=599).contains(code))
            });
            let summary = match (status, message) {
                (Some(code), Some(text)) => format!(
                    "OpenCode · HTTP {code}：{}",
                    text.chars().take(400).collect::<String>()
                ),
                (Some(code), None) => format!("OpenCode API 调用失败（HTTP {code}）"),
                (None, Some(text)) => {
                    format!("OpenCode：{}", text.chars().take(400).collect::<String>())
                }
                (None, None) => format!("OpenCode API 调用失败（{}）", output.status),
            };
            return Err((error["_tag"].as_str().map(str::to_owned), summary));
        }
        Ok(output.stdout)
    }

    pub(crate) async fn recall(
        &self,
        session: &str,
        message: &str,
    ) -> Result<Option<Value>, String> {
        let prefix = format!("/api/session/{session}");
        let inbox: Data<Vec<Value>> = self.get(&format!("{prefix}/inbox")).await?;
        let Some(item) = inbox.data.iter().find(|item| {
            item["id"] == message && item["type"] == "user" && item["delivery"] == "queue"
        }) else {
            return Ok(None);
        };
        self.request("delete", &format!("{prefix}/inbox/{message}"), None)
            .await?;
        // Cancel is a no-op if delivery wins the race. Check the delivered message before
        // telling the browser to restore the draft.
        match self
            .request_tagged("get", &format!("{prefix}/message/{message}"), None)
            .await
        {
            Ok(_) => Ok(None),
            Err((tag, _)) if tag.as_deref() == Some("MessageNotFoundError") => {
                let payload = &item["payload"];
                let images: Vec<_> = payload["files"].as_array().into_iter().flatten().filter_map(|file| {
                    let mime = file["mime"].as_str()?;
                    if !matches!(mime,"image/png" | "image/jpeg" | "image/webp" | "image/gif") { return None; }
                    Some(json!({"name":file["name"].as_str().unwrap_or("图片"), "uri":format!("data:{mime};base64,{}", file["data"].as_str()?)}))
                }).collect();
                Ok(Some(json!({"images":images})))
            }
            Err((_, message)) => Err(message),
        }
    }

    pub(crate) async fn interrupt(&self, id: &str) -> Result<Value, String> {
        let output = self
            .request(
                "post",
                &format!("/api/session/{id}/interrupt?resume=false"),
                None,
            )
            .await?;
        serde_json::from_slice(&output).map_err(|error| format!("无法解析中断结果：{error}"))
    }

    pub(crate) async fn resume_queue(&self, id: &str, head: &str) -> Result<bool, String> {
        let prefix = format!("/api/session/{id}/inbox");
        let inbox: Data<Vec<Value>> = self.get(&prefix).await?;
        let first = inbox
            .data
            .iter()
            .find(|item| item["type"] == "user" && item["delivery"] == "queue");
        if !first.is_some_and(|item| item["id"] == head) {
            return Ok(false);
        }
        // Steering the oldest pending message wakes execution. OpenCode then drains the
        // remaining queued messages in order, with their original payloads intact.
        self.steer_inbox_item(&prefix, head).await
    }

    pub(crate) async fn prioritize_message(&self, id: &str, message: &str) -> Result<bool, String> {
        let prefix = format!("/api/session/{id}/inbox");
        let inbox: Data<Vec<Value>> = self.get(&prefix).await?;
        if !inbox.data.iter().any(|item| {
            item["id"] == message && item["type"] == "user" && item["delivery"] == "queue"
        }) {
            return Ok(false);
        }
        self.steer_inbox_item(&prefix, message).await
    }

    async fn steer_inbox_item(&self, prefix: &str, message: &str) -> Result<bool, String> {
        match self
            .request_tagged(
                "patch",
                &format!("{prefix}/{message}"),
                Some(json!({"delivery":"steer"}).to_string()),
            )
            .await
        {
            Ok(_) => Ok(true),
            Err((tag, _)) if tag.as_deref() == Some("ConflictError") => Ok(false),
            Err((_, message)) => Err(message),
        }
    }

    pub(crate) async fn detail(&self, id: &str) -> Result<Value, String> {
        let prefix = format!("/api/session/{id}");
        let messages = format!("{prefix}/message?limit={MESSAGE_PAGE_SIZE}&order=desc");
        let permissions = format!("{prefix}/permission");
        let forms = format!("{prefix}/form");
        let inbox = format!("{prefix}/inbox");
        let (messages, permissions, forms, inbox) = tokio::join!(
            self.get::<MessagePage>(&messages),
            self.get::<Data<Vec<Value>>>(&permissions),
            self.get::<Data<Vec<Value>>>(&forms),
            self.get::<Data<Vec<Value>>>(&inbox),
        );
        let mut warnings = Vec::new();
        let messages = messages?;
        let compaction_running = messages
            .data
            .iter()
            .any(|message| message["type"] == "compaction" && message["status"] == "running");
        let permissions = optional(permissions, "待授权列表不可用", &mut warnings).map(|result| result.data.into_iter().map(|p| json!({
            "id": p["id"], "action": p["action"], "resources": p["resources"], "message": p["message"],
        })).collect::<Vec<_>>());
        let forms = optional(forms, "待填写表单不可用", &mut warnings).map(|result| {
            result
                .data
                .into_iter()
                .map(|f| {
                    json!({
                        "id": f["id"], "title": f["title"], "fields": f["fields"],
                    })
                })
                .collect::<Vec<_>>()
        });
        let inbox = optional(inbox, "消息队列不可用", &mut warnings);
        let compaction_pending = compaction_running
            || inbox
                .as_ref()
                .is_some_and(|inbox| inbox.data.iter().any(|item| item["type"] == "compaction"));
        let queued: Vec<_> = inbox
            .iter()
            .flat_map(|result| &result.data)
            .filter(|item| item["type"] == "user" && item["delivery"] == "queue")
            .filter_map(|item| {
                let payload = &item["payload"];
                let text = payload["metadata"]["boardOriginalText"]
                    .as_str()
                    .or_else(|| payload["text"].as_str())?;
                 Some(json!({"id":item["id"].as_str()?, "text":text, "skills":skill_ids(payload),
                     "images":image_names(payload), "memories":payload["metadata"]["boardMemories"]}))
            })
            .collect();
        let mut detail = messages.display(id);
        detail["permissions"] = json!(permissions);
        detail["forms"] = json!(forms);
        detail["queued"] = json!(queued);
        detail["compactionPending"] = json!(compaction_pending);
        detail["warnings"] = json!(warnings);
        Ok(detail)
    }

    pub(crate) async fn older_history(&self, id: &str, cursor: &str) -> Result<Value, String> {
        let path = format!(
            "/api/session/{id}/message?limit={MESSAGE_PAGE_SIZE}&cursor={}",
            encode(cursor)
        );
        Ok(self.get::<MessagePage>(&path).await?.display(id))
    }

    pub(crate) async fn session_directory(&self, id: &str) -> Result<String, String> {
        let session: Data<Session> = self.get(&format!("/api/session/{id}")).await?;
        Ok(session.data.location.directory)
    }

    async fn attention(&self, directory: &str) -> Attention {
        let query = format!("?location%5Bdirectory%5D={}", encode(directory));
        let permissions = format!("/api/permission/request{query}");
        let forms = format!("/api/form{query}");
        let (permissions, forms) = tokio::join!(
            self.get::<Data<Vec<Pending>>>(&permissions),
            self.get::<Data<Vec<Pending>>>(&forms),
        );
        Attention {
            checked: permissions.is_ok() && forms.is_ok(),
            permissions: pending_ids(permissions),
            forms: pending_ids(forms),
        }
    }

    pub async fn snapshot(&self) -> Result<Snapshot, String> {
        let (sessions, active, jobs, locations) = tokio::join!(
            self.sessions(),
            self.get::<Data<HashMap<String, Active>>>("/api/session/active"),
            self.get::<Data<Vec<Job>>>("/api/experimental/job?kind=subagent"),
            self.get::<Vec<Location>>("/api/debug/location"),
        );
        let mut warnings = Vec::new();
        let mut sessions = sessions?;
        let active =
            optional(active, "无法读取活跃会话", &mut warnings).map(|response| response.data);
        let mut job_list = optional(jobs, "无法读取后台子 Agent", &mut warnings)
            .map(|response| response.data)
            .unwrap_or_default();
        job_list.sort_by_key(|job| (job.status == "running", job.time.started));
        let jobs: HashMap<_, _> = job_list
            .into_iter()
            .map(|job| (job.child_session_id.clone(), job))
            .collect();
        let locations =
            optional(locations, "无法读取已加载的工作目录", &mut warnings).unwrap_or_default();
        let directories: BTreeSet<_> = locations
            .into_iter()
            .map(|location| location.directory)
            .collect();
        let mut checks = JoinSet::new();
        for directory in directories {
            // These calls only target locations already loaded by the shared service.
            let client = self.clone();
            checks.spawn(async move {
                let result = client.attention(&directory).await;
                (directory, result)
            });
        }
        let mut attention = HashMap::new();
        while let Some(check) = checks.join_next().await {
            let (directory, result) = check.map_err(|error| error.to_string())?;
            if !result.checked {
                warnings.push(format!("部分待处理状态不可用：{directory}"));
            }
            attention.insert(directory, result);
        }

        let mut ids: HashSet<String> = active
            .iter()
            .flat_map(|items| items.keys().cloned())
            .collect();
        ids.extend(
            jobs.values()
                .flat_map(|job| [job.session_id.clone(), job.child_session_id.clone()]),
        );
        for pending in attention.values() {
            ids.extend(pending.permissions.iter().chain(&pending.forms).cloned());
        }
        self.fill_sessions(&mut sessions, &mut ids, &mut warnings)
            .await;
        let mut agents: Vec<_> = ids
            .iter()
            .chain(sessions.keys())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .map(|id| agent_row(id, &sessions, active.as_ref(), &jobs, &attention))
            .collect();
        let mut probes = JoinSet::new();
        for agent in agents
            .iter()
            .filter(|agent| agent.status == "running" && agent.can_reply)
        {
            let id = agent.id.clone();
            let client = self.clone();
            probes.spawn(async move {
                let path = format!("/api/session/{}/message?limit=1&order=desc", encode(&id));
                let tools = client
                    .get::<Data<Vec<Value>>>(&path)
                    .await
                    .ok()
                    .and_then(|page| page.data.into_iter().next())
                    .map(|message| {
                        message["content"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|part| {
                                part["type"] == "tool"
                                    && matches!(
                                        part["state"]["status"].as_str(),
                                        Some("running" | "streaming")
                                    )
                            })
                            .map(|tool| display_tool(tool, &id))
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                (id, tools)
            });
        }
        let mut tools_by_id = HashMap::new();
        while let Some(Ok((id, tools))) = probes.join_next().await {
            tools_by_id.insert(id, tools);
        }
        for agent in &mut agents {
            agent.active_tools = tools_by_id.remove(&agent.id).unwrap_or_default();
        }
        warnings.sort();
        Ok(Snapshot {
            updated_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            warnings,
            agents,
        })
    }

    async fn fill_sessions(
        &self,
        sessions: &mut HashMap<String, Session>,
        ids: &mut HashSet<String>,
        warnings: &mut Vec<String>,
    ) {
        let mut attempted = HashSet::new();
        loop {
            ids.extend(
                sessions
                    .values()
                    .filter_map(|session| session.parent_id.clone()),
            );
            let missing: Vec<_> = ids
                .iter()
                .filter(|id| !sessions.contains_key(*id) && !attempted.contains(*id))
                .cloned()
                .collect();
            if missing.is_empty() {
                break;
            }
            attempted.extend(missing.iter().cloned());
            let mut lookups = JoinSet::new();
            for id in missing {
                let client = self.clone();
                lookups.spawn(async move {
                    let path = format!("/api/session/{}", encode(&id));
                    (id, client.get::<Data<Session>>(&path).await)
                });
            }
            while let Some(lookup) = lookups.join_next().await {
                let Ok((id, response)) = lookup else {
                    warnings.push("部分会话详情读取失败".to_owned());
                    continue;
                };
                match response {
                    Ok(response) if response.data.id == id => {
                        sessions.insert(id, response.data);
                    }
                    _ => {
                        warnings.push(format!("无法读取会话详情：{id}"));
                    }
                }
            }
        }
    }
}

fn optional<T>(result: Result<T, String>, label: &str, warnings: &mut Vec<String>) -> Option<T> {
    match result {
        Ok(value) => Some(value),
        Err(error) => {
            warnings.push(format!("{label}：{error}"));
            None
        }
    }
}

fn pending_ids(result: Result<Data<Vec<Pending>>, String>) -> HashSet<String> {
    result
        .into_iter()
        .flat_map(|response| response.data)
        .map(|item| item.session_id)
        .collect()
}

pub(crate) fn encode(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            encoded.push(char::from(byte));
        } else {
            use std::fmt::Write;
            let _ = write!(encoded, "%{byte:02X}");
        }
    }
    encoded
}

impl AgentRow {
    pub(crate) fn new_session(session: Session) -> Self {
        let id = session.id.clone();
        let sessions = HashMap::from([(id.clone(), session)]);
        let mut row = agent_row(&id, &sessions, None, &HashMap::new(), &HashMap::new());
        row.status = "new";
        row
    }
}

fn agent_row(
    id: &str,
    sessions: &HashMap<String, Session>,
    active: Option<&HashMap<String, Active>>,
    jobs: &HashMap<String, Job>,
    attention: &HashMap<String, Attention>,
) -> AgentRow {
    let session = sessions.get(id);
    let job = jobs.get(id);
    let directory = session
        .or_else(|| job.and_then(|job| sessions.get(&job.session_id)))
        .map(|session| session.location.directory.clone());
    let waiting_for = [
        (
            "权限",
            attention.values().any(|item| item.permissions.contains(id)),
        ),
        (
            "表单",
            attention.values().any(|item| item.forms.contains(id)),
        ),
    ]
    .into_iter()
    .filter_map(|(label, pending)| pending.then_some(label))
    .collect::<Vec<_>>();
    let running = active
        .and_then(|items| items.get(id))
        .is_some_and(|item| item.kind == "running");
    let checked = directory
        .as_ref()
        .and_then(|dir| attention.get(dir))
        .is_some_and(|item| item.checked);
    let status = if !waiting_for.is_empty() {
        "waiting"
    } else if running {
        "running"
    } else {
        match job.map(|job| job.status.as_str()) {
            Some("running") => "running",
            Some("completed") => "completed",
            Some("error") => "error",
            Some("cancelled") => "cancelled",
            None if session.is_some()
                && checked
                && active.is_some_and(|items| !items.contains_key(id)) =>
            {
                match session.and_then(|session| session.outcome.as_deref()) {
                    Some("failed") => "error",
                    Some("interrupted") => "cancelled",
                    _ if session.is_some_and(|session| {
                        session.time.busy.is_none() && session.time.idle.is_none()
                    }) =>
                    {
                        "new"
                    }
                    _ => "idle",
                }
            }
            _ => "unknown",
        }
    };
    AgentRow {
        id: id.to_owned(),
        parent_id: match session {
            Some(session) => session.parent_id.clone(),
            None => job.map(|job| job.session_id.clone()),
        },
        title: session
            .and_then(|session| session.title.clone())
            .or_else(|| job.and_then(|job| job.title.clone()))
            .unwrap_or_else(|| id.to_owned()),
        agent: session
            .and_then(|session| session.agent.clone())
            .or_else(|| job.map(|job| job.agent.clone())),
        directory,
        updated_at: session
            .map(|session| session.time.updated)
            .into_iter()
            .chain(job.map(|job| job.time.completed.unwrap_or(job.time.started)))
            .max(),
        started_at: session
            .and_then(|session| session.time.busy)
            .or_else(|| job.map(|job| job.time.started)),
        created_at: session
            .and_then(|session| session.time.created)
            .or_else(|| job.map(|job| job.time.started)),
        last_conversation_at: session.and_then(|session| session.time.busy.max(session.time.idle)),
        can_reply: session.is_some(),
        active_tools: Vec::new(),
        model: session.and_then(|session| session.model.clone()),
        tokens: session.and_then(|session| session.tokens.clone()),
        status,
        waiting_for,
    }
}

fn skill_ids(message: &Value) -> Vec<&str> {
    message["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|skill| skill["id"].as_str())
        .collect()
}

fn image_names(message: &Value) -> Vec<&str> {
    message["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|file| {
            let image = file["mime"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("image/"))
                || file["uri"]
                    .as_str()
                    .is_some_and(|uri| uri.starts_with("data:image/"));
            image.then(|| file["name"].as_str().unwrap_or("图片"))
        })
        .collect()
}

fn display_message(message: &Value, session: &str) -> Option<Value> {
    let kind = message["type"].as_str()?;
    let mut parts = Vec::new();
    match kind {
        "user" => {
            parts.push(json!({"type": "text", "text": message["metadata"]["boardOriginalText"].as_str().or_else(|| message["text"].as_str())}));
            let skills = skill_ids(message);
            if !skills.is_empty() { parts.push(json!({"type":"skills", "ids":skills})); }
            let images = image_names(message);
            if !images.is_empty() { parts.push(json!({"type":"images", "names":images})); }
            if let Some(entries) = message["metadata"]["boardMemories"].as_array() {
                parts.push(json!({"type":"memories", "entries":entries}));
            }
        }
        "shell" => parts.push(json!({
            "type":"shell", "command":message["command"], "status":message["status"],
            "exit":message["exit"], "output":message["output"]["output"],
            "truncated":message["output"]["truncated"],
        })),
        "assistant" => {
            for part in message["content"].as_array()? {
                match part["type"].as_str() {
                    Some("text") => {
                        if let Some(text) = part["text"].as_str() {
                            parts.push(json!({"type": "markdown", "html": render_markdown(text, session, ""), "text": text}));
                        }
                    }
                    Some("tool") => parts.push(display_tool(part, session)),
                    _ => {}
                }
            }
        }
        "idle" => parts.push(json!({"type": "outcome", "outcome": message["outcome"], "error": ExecutionError::from_upstream(&message["error"])})),
        _ => return None,
    }
    (!parts.is_empty()).then(|| json!({"id": message["id"], "type": kind, "parts": parts, "created": message["time"]["created"]}))
}

#[cfg(test)]
#[test]
fn failed_turn_history_displays_structured_reason() {
    let message = display_message(&json!({"type":"idle", "outcome":"failed", "error":{
        "type":"ProviderError", "status":503, "message":"Unavailable", "response":{"body":"raw response"}
    }}), "ses_example").unwrap();
    assert_eq!(
        message["parts"][0]["error"],
        json!({"type":"ProviderError", "status":503, "message":"Unavailable"})
    );
}

pub(crate) fn render_markdown(text: &str, session: &str, directory: &str) -> String {
    use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd, html};

    let options = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH;
    let events = Parser::new_ext(text, options).map(|event| match event {
        Event::Html(source) | Event::InlineHtml(source) => Event::Text(source),
        Event::Start(Tag::Image {
            link_type,
            dest_url,
            title,
            id,
        }) => Event::Start(Tag::Link {
            link_type,
            dest_url,
            title,
            id,
        }),
        Event::End(TagEnd::Image) => Event::End(TagEnd::Link),
        event => event,
    });
    let mut rendered = String::new();
    html::push_html(&mut rendered, events);
    ammonia::Builder::default()
        .rm_tags(&["img"])
        .url_relative(ammonia::UrlRelative::Custom(Box::new(
            crate::workspace_files::Links { session, directory },
        )))
        .clean(&rendered)
        .to_string()
}

fn display_tool(tool: &Value, session: &str) -> Value {
    let input = &tool["state"]["input"];
    let name = tool["name"].as_str().unwrap_or_default();
    let file = ["filePath", "file_path", "path"]
        .into_iter()
        .find_map(|key| input[key].as_str());
    let target = file
        .or_else(|| {
            ["pattern", "description"]
                .into_iter()
                .find_map(|key| input[key].as_str())
        })
        .or_else(|| {
            input["patchText"].as_str().and_then(|patch| {
                patch.lines().find_map(|line| {
                    ["*** Update File: ", "*** Add File: ", "*** Delete File: "]
                        .into_iter()
                        .find_map(|prefix| line.strip_prefix(prefix))
                })
            })
        })
        .map(|text| text.chars().take(160).collect::<String>());
    let href = file
        .filter(|path| {
            !matches!(name, "glob" | "grep" | "search" | "ls" | "list")
                && path.rsplit(['/', '\\']).next().is_some_and(|name| {
                    std::path::Path::new(name)
                        .extension()
                        .is_some_and(|ext| !ext.is_empty())
                })
        })
        .and_then(|path| crate::workspace_files::file_link(session, path));
    json!({"type": "tool", "name": tool["name"], "status": tool["state"]["status"], "target": target, "href": href})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_file_links_use_the_full_path_and_skip_search_patterns() {
        let target = format!("docs/{}/image #1.png", "example".repeat(30));
        let tool = json!({"name":"read", "state":{"status":"completed", "input":{"path":target}}});
        let display = display_tool(&tool, "ses_example");
        assert_eq!(display["target"].as_str().unwrap().chars().count(), 160);
        assert_eq!(
            display["href"],
            format!("/api/session/ses_example/file?path={}", encode(&target))
        );
        let search =
            json!({"name":"grep", "state":{"input":{"path":"docs/guide.md", "pattern":"sample"}}});
        assert!(display_tool(&search, "ses_example")["href"].is_null());
    }

    #[test]
    fn renders_agent_markdown_and_filters_active_content() {
        let html = render_markdown(
            "1. **环境门禁**  \n   用 `git blame` 查看。\n2. 第二项\n\n```sh\ngit status\n```\n\n[官网](https://opencode.ai/) [危险链接](javascript:alert%281%29) <script>alert(1)</script> ![图](https://example.com/image.png) [文件](../assets/my%20image.png) [内部接口](/api/status) [文档](guide.md) ![截图](assets/screen.png)",
            "ses_example",
            "docs",
        );
        for snippet in [
            "<ol>",
            "<strong>环境门禁</strong>",
            "<br>",
            "<code>git blame</code>",
            "<pre><code",
            "href=\"https://opencode.ai/\"",
            "href=\"https://example.com/image.png\"",
            "href=\"/api/session/ses_example/file?path=docs%2F..%2Fassets%2Fmy%20image.png\"",
            "href=\"/api/session/ses_example/file?path=docs%2Fguide.md\"",
            "href=\"/api/session/ses_example/file?path=docs%2Fassets%2Fscreen.png\"",
            "&lt;script&gt;",
        ] {
            assert!(html.contains(snippet), "missing {snippet} in {html}");
        }
        for snippet in [
            "href=\"javascript:",
            "href=\"/api/status",
            "<script>",
            "<img",
        ] {
            assert!(!html.contains(snippet), "unexpected {snippet} in {html}");
        }
    }

    #[test]
    fn pending_requests_take_priority_over_running() {
        let active = HashMap::from([(
            "ses_child".to_owned(),
            Active {
                kind: "running".to_owned(),
            },
        )]);
        let attention = HashMap::from([(
            "/workspace".to_owned(),
            Attention {
                permissions: HashSet::from(["ses_child".to_owned()]),
                forms: HashSet::from(["ses_child".to_owned()]),
                checked: true,
            },
        )]);
        let row = agent_row(
            "ses_child",
            &HashMap::new(),
            Some(&active),
            &HashMap::new(),
            &attention,
        );
        assert_eq!(row.status, "waiting");
        assert_eq!(row.waiting_for, ["权限", "表单"]);
    }

    #[test]
    fn completed_job_supplies_child_details_outside_recent_sessions() {
        let parent: Session = serde_json::from_value(serde_json::json!({
            "id": "ses_parent", "location": {"directory": "/workspace"}, "time": {"updated": 10}
        }))
        .unwrap();
        let job: Job = serde_json::from_value(serde_json::json!({
            "sessionID": "ses_parent", "childSessionID": "ses_child", "agent": "explore",
            "title": "Explore", "status": "completed", "time": {"started": 10, "completed": 20}
        }))
        .unwrap();
        let row = agent_row(
            "ses_child",
            &HashMap::from([(parent.id.clone(), parent)]),
            Some(&HashMap::new()),
            &HashMap::from([(job.child_session_id.clone(), job)]),
            &HashMap::new(),
        );
        assert_eq!(row.parent_id.as_deref(), Some("ses_parent"));
        assert_eq!(row.directory.as_deref(), Some("/workspace"));
        assert_eq!(row.status, "completed");
        assert_eq!(row.updated_at, Some(20));
    }
}
