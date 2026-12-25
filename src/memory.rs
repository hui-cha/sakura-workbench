use crate::{
    ApiError, App, error,
    opencode::{Client, Data},
    validate_id,
    workspaces::directory,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, io, path::PathBuf, sync::Arc};
use tokio::{fs, io::AsyncWriteExt, sync::Mutex};

#[derive(Clone)]
pub(crate) struct Notebook {
    root: PathBuf,
    writes: Arc<Mutex<()>>,
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Header {
    id: String,
    workspace: Option<String>,
    updated_at: String,
}

#[derive(Deserialize, Serialize, PartialEq)]
pub(crate) struct Entry {
    #[serde(flatten)]
    header: Header,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Edit {
    id: String,
    workspace: Option<String>,
    text: String,
    updated_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Revision {
    updated_at: String,
}

fn storage_error(cause: io::Error) -> ApiError {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("无法访问本地记忆：{cause}"),
    )
}

fn changed() -> ApiError {
    error(StatusCode::CONFLICT, "记忆已修改或删除，请重新打开记忆本")
}

impl Notebook {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            root,
            writes: Arc::default(),
        }
    }

    fn path(&self, id: &str) -> PathBuf {
        self.root.join(format!("{id}.md"))
    }

    async fn read(&self, id: &str) -> io::Result<Option<Entry>> {
        let path = self.path(id);
        match fs::symlink_metadata(&path).await {
            Ok(meta) if meta.is_file() => {}
            Ok(_) => return Err(io::Error::other("记忆路径不是普通文件")),
            Err(cause) if cause.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(cause) => return Err(cause),
        }
        let content = fs::read_to_string(path).await?;
        let (header, text) = content
            .strip_prefix("---\n")
            .and_then(|content| content.split_once("\n---\n"))
            .ok_or_else(|| io::Error::other("无效的 Markdown 记忆文件头"))?;
        let header: Header = serde_json::from_str(header)?;
        if header.id != id {
            return Err(io::Error::other("记忆 ID 与文件名不一致"));
        }
        Ok(Some(Entry {
            header,
            text: text.trim().into(),
        }))
    }

    async fn write(&self, entry: &Entry) -> io::Result<()> {
        fs::create_dir_all(&self.root).await?;
        let path = self.path(&entry.header.id);
        let temporary = path.with_extension(format!("{}.tmp", std::process::id()));
        let content = format!(
            "---\n{}\n---\n{}\n",
            serde_json::to_string_pretty(&entry.header)?,
            entry.text
        );
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&temporary).await?;
        let result = async move {
            file.write_all(content.as_bytes()).await?;
            file.sync_all().await
        }
        .await;
        let result = match result {
            Ok(()) => fs::rename(&temporary, path).await,
            Err(cause) => Err(cause),
        };
        if result.is_err() {
            let _ = fs::remove_file(temporary).await;
        }
        result
    }

    pub(crate) async fn for_reply<'a>(
        &self,
        client: &Client,
        session: &str,
        selected: &'a [Entry],
    ) -> Result<Vec<&'a str>, ApiError> {
        let invalid = || {
            error(
                StatusCode::BAD_REQUEST,
                "每轮最多引用 5 条有效记忆（每条最多 2 KB）",
            )
        };
        if selected.len() > 5 {
            return Err(invalid());
        }
        let mut ids = HashSet::new();
        for entry in selected {
            validate_id(&entry.header.id, "mem_")?;
            if !ids.insert(&entry.header.id) || entry.text.is_empty() || entry.text.len() > 2048 {
                return Err(invalid());
            }
        }
        let workspace = if selected
            .iter()
            .any(|entry| entry.header.workspace.is_some())
        {
            let response: Data<Value> = client
                .get(&format!("/api/session/{session}"))
                .await
                .map_err(|message| error(StatusCode::BAD_GATEWAY, message))?;
            let path = response.data["location"]["directory"]
                .as_str()
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "当前会话没有可用的工作区"))?;
            Some(directory(Some(path)).await?)
        } else {
            None
        };
        let _lock = self.writes.lock().await;
        for entry in selected {
            if let Some(expected) = entry.header.workspace.as_deref()
                && workspace.as_deref() != Some(std::path::Path::new(expected))
            {
                return Err(error(StatusCode::BAD_REQUEST, "不能引用其他工作区的记忆"));
            }
            if self
                .read(&entry.header.id)
                .await
                .map_err(storage_error)?
                .as_ref()
                != Some(entry)
            {
                return Err(changed());
            }
        }
        Ok(selected.iter().map(|entry| entry.text.as_str()).collect())
    }
}

impl Notebook {
    pub(crate) async fn workspace_context(
        &self,
        directories: &[String],
    ) -> Result<Vec<Value>, ApiError> {
        if directories.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self
            .entries()
            .await?
            .into_iter()
            .filter_map(|entry| {
                let workspace = entry.header.workspace?;
                directories
                    .contains(&workspace)
                    .then(|| serde_json::json!({"directory":workspace,"text":entry.text}))
            })
            .take(12)
            .collect())
    }

    async fn entries(&self) -> Result<Vec<Entry>, ApiError> {
        let notebook = self;
        let _lock = notebook.writes.lock().await;
        let mut files = match fs::read_dir(&notebook.root).await {
            Ok(files) => files,
            Err(cause) if cause.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(cause) => return Err(storage_error(cause)),
        };
        let mut entries = Vec::new();
        while let Some(file) = files.next_entry().await.map_err(storage_error)? {
            let path = file.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("md") {
                continue;
            }
            let Some(id) = path
                .file_stem()
                .and_then(|name| name.to_str())
                .filter(|id| validate_id(id, "mem_").is_ok())
            else {
                continue;
            };
            if let Some(entry) = notebook.read(id).await.map_err(storage_error)? {
                entries.push(entry);
            }
        }
        entries.sort_by(|a, b| {
            (b.header.updated_at.as_str(), &b.header.id)
                .cmp(&(a.header.updated_at.as_str(), &a.header.id))
        });
        Ok(entries)
    }
}

pub(crate) async fn list(State(state): State<App>) -> Result<Json<Vec<Entry>>, ApiError> {
    state.memory.entries().await.map(Json)
}

pub(crate) async fn save(
    State(state): State<App>,
    Json(edit): Json<Edit>,
) -> Result<Json<Entry>, ApiError> {
    validate_id(&edit.id, "mem_")?;
    let text = edit.text.trim();
    if text.is_empty() || text.len() > 2048 {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "请输入记忆正文（最多 2 KB）",
        ));
    }
    let notebook = &state.memory;
    let _lock = notebook.writes.lock().await;
    let previous = notebook.read(&edit.id).await.map_err(storage_error)?;
    if previous.as_ref().map(|entry| &entry.header.updated_at) != edit.updated_at.as_ref() {
        return Err(changed());
    }
    let workspace = match edit.workspace {
        Some(path)
            if previous
                .as_ref()
                .and_then(|entry| entry.header.workspace.as_ref())
                == Some(&path) =>
        {
            Some(path)
        }
        Some(path) => Some(directory(Some(&path)).await?.to_string_lossy().into_owned()),
        None => None,
    };
    let entry = Entry {
        header: Header {
            id: edit.id,
            workspace,
            updated_at: Utc::now().to_rfc3339_opts(SecondsFormat::Nanos, true),
        },
        text: text.into(),
    };
    notebook.write(&entry).await.map_err(storage_error)?;
    Ok(Json(entry))
}

pub(crate) async fn remove(
    State(state): State<App>,
    Path(id): Path<String>,
    Json(revision): Json<Revision>,
) -> Result<StatusCode, ApiError> {
    validate_id(&id, "mem_")?;
    let notebook = &state.memory;
    let _lock = notebook.writes.lock().await;
    let entry = notebook
        .read(&id)
        .await
        .map_err(storage_error)?
        .ok_or_else(changed)?;
    if entry.header.updated_at != revision.updated_at {
        return Err(changed());
    }
    fs::remove_file(notebook.path(&id))
        .await
        .map_err(storage_error)?;
    Ok(StatusCode::NO_CONTENT)
}
