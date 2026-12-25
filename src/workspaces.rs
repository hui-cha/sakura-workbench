use crate::{
    ApiError, App, error,
    opencode::{AgentRow, Data, Session, encode},
    validate_id,
};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    env, io,
    path::{Component, Path, PathBuf},
};

#[derive(Deserialize)]
pub struct DirectoryQuery {
    directory: Option<String>,
}

pub(crate) async fn directory(value: Option<&str>) -> Result<PathBuf, ApiError> {
    let home = || {
        env::var_os("HOME")
            .or_else(|| env::var_os("USERPROFILE"))
            .map(PathBuf::from)
            .ok_or_else(|| error(StatusCode::BAD_REQUEST, "找不到主目录，请输入绝对路径"))
    };
    let path = match value {
        None | Some("~") => home()?,
        Some(path) => match path.strip_prefix("~/").or_else(|| {
            if cfg!(windows) {
                path.strip_prefix(r"~\")
            } else {
                None
            }
        }) {
            Some(rest) => home()?.join(rest),
            None => PathBuf::from(path),
        },
    };
    if !path.is_absolute() {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "请输入绝对路径或以 ~/ 开头的路径",
        ));
    }
    let path = tokio::fs::canonicalize(path).await.map_err(fs_error)?;
    if !tokio::fs::metadata(&path).await.map_err(fs_error)?.is_dir() || path.to_str().is_none() {
        return Err(error(StatusCode::BAD_REQUEST, "请选择可读取的目录"));
    }
    #[cfg(windows)]
    let path = strip_verbatim_prefix(path);
    Ok(path)
}

/// Convert drive and UNC paths to the usual Windows spelling for OpenCode and the UI.
#[cfg(windows)]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    use std::path::Prefix;

    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return path;
    };
    let Some(text) = path.to_str() else {
        return path;
    };
    match prefix.kind() {
        Prefix::VerbatimDisk(_) => PathBuf::from(&text[4..]),
        Prefix::VerbatimUNC(..) => PathBuf::from(format!(r"\\{}", &text[8..])),
        _ => path,
    }
}

fn fs_error(err: io::Error) -> ApiError {
    let status = match err.kind() {
        io::ErrorKind::NotFound => StatusCode::NOT_FOUND,
        io::ErrorKind::PermissionDenied => StatusCode::FORBIDDEN,
        io::ErrorKind::AlreadyExists => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    error(status, format!("目录操作失败：{err}"))
}

pub async fn browse(Query(query): Query<DirectoryQuery>) -> Result<Json<Value>, ApiError> {
    #[cfg(windows)]
    let query = DirectoryQuery {
        directory: query.directory.map(|path| match path.as_bytes() {
            [letter, b':'] if letter.is_ascii_alphabetic() => format!("{path}\\"),
            _ => path,
        }),
    };
    let path = directory(query.directory.as_deref()).await?;
    let mut entries = tokio::fs::read_dir(&path).await.map_err(fs_error)?;
    let mut folders = Vec::new();
    while let Some(entry) = entries.next_entry().await.map_err(fs_error)? {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let kind = entry.file_type().await.map_err(fs_error)?;
        if kind.is_dir()
            || (kind.is_symlink()
                && tokio::fs::metadata(entry.path())
                    .await
                    .is_ok_and(|meta| meta.is_dir()))
        {
            folders.push(name);
        }
    }
    folders.sort_unstable();
    Ok(Json(
        json!({"directory":path, "parent":path.parent(), "folders":folders}),
    ))
}

pub async fn drives() -> Json<Vec<String>> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;

        // SAFETY: GetLogicalDrives takes no arguments and returns a bitmask by value.
        let mask = unsafe { GetLogicalDrives() };
        return Json(
            (b'A'..=b'Z')
                .filter(|letter| mask & (1 << (letter - b'A')) != 0)
                .map(|letter| format!("{}:\\", char::from(letter)))
                .collect(),
        );
    }
    #[cfg(not(windows))]
    Json(Vec::new())
}

#[derive(Deserialize)]
pub struct NewFolder {
    directory: String,
    name: String,
}

pub async fn mkdir(Json(body): Json<NewFolder>) -> Result<Json<Value>, ApiError> {
    let name = body.name.trim();
    let mut components = Path::new(name).components();
    if !matches!(components.next(), Some(Component::Normal(part)) if part == name)
        || components.next().is_some()
        || name.contains(['/', '\\', '\0'])
    {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "请输入单个文件夹名称，不包含路径分隔符",
        ));
    }
    let parent = directory(Some(&body.directory)).await?;
    let path = parent.join(name);
    tokio::fs::create_dir(&path).await.map_err(fs_error)?;
    Ok(Json(json!({"directory":path})))
}

pub async fn models(
    State(state): State<App>,
    Query(query): Query<DirectoryQuery>,
) -> Result<Json<Value>, ApiError> {
    let path = directory(query.directory.as_deref()).await?;
    let query = format!(
        "?location%5Bdirectory%5D={}",
        encode(&path.to_string_lossy())
    );
    let catalog = format!("/api/model{query}");
    let default = format!("/api/model/default{query}");
    let (list, default) = tokio::join!(
        state.client.get::<Data<Vec<Value>>>(&catalog),
        state.client.get::<Data<ModelChoice>>(&default)
    );
    let models: Vec<_> = list
        .map_err(gateway)?
        .data
        .into_iter()
        .filter(|model| model["enabled"] != false && (model["type"].is_null() || model["type"] == "chat"))
        .filter_map(|model| {
            let variants: Vec<_> = model["variants"].as_array().into_iter().flatten()
                .filter_map(|variant| variant["id"].as_str()).collect();
            Some(json!({"id": model["id"].as_str()?, "providerID":model["providerID"].as_str()?, "name":model["name"], "variants":variants}))
        })
        .collect();
    Ok(Json(
        json!({"models":models, "defaultModel": default.ok().map(|result| result.data)}),
    ))
}

#[derive(Deserialize)]
pub struct NewSession {
    id: String,
    directory: String,
    model: Option<ModelChoice>,
}

#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelChoice {
    id: String,
    #[serde(rename = "providerID")]
    provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    variant: Option<String>,
}

pub async fn create(
    State(state): State<App>,
    Json(body): Json<NewSession>,
) -> Result<Json<AgentRow>, ApiError> {
    validate_id(&body.id, "ses")?;
    let directory = directory(Some(&body.directory)).await?;
    let result: Data<Session> = state
        .client
        .post_json(
            "/api/session",
            json!({"id":body.id, "location":{"directory":directory}, "model":body.model}),
        )
        .await
        .map_err(gateway)?;
    state.changed.notify_one();
    Ok(Json(AgentRow::new_session(result.data)))
}

fn gateway(message: String) -> ApiError {
    error(StatusCode::BAD_GATEWAY, message)
}
