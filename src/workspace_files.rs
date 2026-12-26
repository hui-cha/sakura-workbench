use crate::{ApiError, App, error, opencode, validate_id};
use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{Html, IntoResponse, Response},
};
use percent_encoding::percent_decode_str;
use serde::Deserialize;
use std::{borrow::Cow, io, path::Path as FsPath};
use tokio::{fs, io::AsyncReadExt};

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_MARKDOWN_BYTES: u64 = 1024 * 1024;

pub(crate) struct Links<'a> {
    pub session: &'a str,
    pub directory: &'a str,
}

impl<'a> ammonia::UrlRelativeEvaluate<'a> for Links<'a> {
    fn evaluate<'url>(&self, destination: &'url str) -> Option<Cow<'url, str>> {
        link(self.session, self.directory, destination).map(Cow::Owned)
    }
}

fn link(session: &str, directory: &str, destination: &str) -> Option<String> {
    let (path, fragment) = destination.split_once('#').unwrap_or((destination, ""));
    let path = percent_decode_str(path).decode_utf8().ok()?;
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    if !relative_path(&path) {
        return None;
    }
    let path = if directory.is_empty() {
        path.to_string()
    } else {
        format!("{directory}/{path}")
    };
    let mut href = file_link(session, &path)?;
    if !fragment.is_empty() {
        href.push('#');
        href.push_str(&opencode::encode(
            &percent_decode_str(fragment).decode_utf8().ok()?,
        ));
    }
    Some(href)
}

pub(crate) fn file_link(session: &str, path: &str) -> Option<String> {
    #[cfg(windows)]
    let path = path.replace('\\', "/");
    #[cfg(windows)]
    let path = path.as_str();
    relative_path(path).then(|| {
        format!(
            "/api/session/{session}/file?path={}",
            opencode::encode(path)
        )
    })
}

fn relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && (!cfg!(windows) || !path.contains([':', '\\']))
        && !path.chars().any(char::is_control)
        && path
            .split('/')
            .all(|part| part == "." || part == ".." || !part.starts_with('.'))
}

#[derive(Deserialize)]
pub(crate) struct FileQuery {
    path: String,
}

pub(crate) async fn open(
    State(state): State<App>,
    Path(id): Path<String>,
    Query(query): Query<FileQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    validate_id(&id, "ses")?;
    if headers
        .get("sec-fetch-site")
        .is_some_and(|site| site != "same-origin" && site != "none")
    {
        return Err(forbidden());
    }
    if query.path.len() > 4096 || !relative_path(&query.path) {
        return Err(error(StatusCode::BAD_REQUEST, "无效的工作区文件路径"));
    }
    let directory = state
        .client
        .session_directory(&id)
        .await
        .map_err(|message| error(StatusCode::BAD_GATEWAY, message))?;
    let directory = fs::canonicalize(directory).await.map_err(file_error)?;
    let path = fs::canonicalize(directory.join(query.path))
        .await
        .map_err(file_error)?;
    let relative = path.strip_prefix(&directory).map_err(|_| forbidden())?;
    if relative
        .components()
        .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err(forbidden());
    }

    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let markdown = matches!(extension.as_str(), "md" | "markdown");
    let content_type = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "pdf" => "application/pdf",
        _ => "text/plain; charset=utf-8",
    };
    let download = matches!(
        extension.as_str(),
        "docx" | "xlsx" | "pptx" | "odt" | "ods" | "odp" | "zip"
    );
    let limit = if markdown {
        MAX_MARKDOWN_BYTES
    } else {
        MAX_FILE_BYTES
    };
    let metadata = fs::metadata(&path).await.map_err(file_error)?;
    if !metadata.is_file() {
        return Err(error(StatusCode::NOT_FOUND, "找不到工作区文件"));
    }
    if metadata.len() > limit {
        return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "文件超过预览大小限制"));
    }
    let mut bytes = Vec::new();
    fs::File::open(&path)
        .await
        .map_err(file_error)?
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(file_error)?;
    if bytes.len() as u64 > limit {
        return Err(error(StatusCode::PAYLOAD_TOO_LARGE, "文件超过预览大小限制"));
    }

    let mut response = if markdown {
        let text = str::from_utf8(&bytes).map_err(|_| {
            error(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Markdown 文件不是 UTF-8",
            )
        })?;
        let title = relative
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Markdown");
        let parent = relative
            .parent()
            .and_then(FsPath::to_str)
            .unwrap_or("")
            .replace(std::path::MAIN_SEPARATOR, "/");
        let document = opencode::render_markdown(text, &id, &parent);
        Html(format!("<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>工作区文档</title><style>body{{font:16px/1.65 system-ui;max-width:76ch;margin:2rem auto;padding:0 1rem;overflow-wrap:anywhere;color-scheme:light dark}}pre{{white-space:pre-wrap}}table{{border-collapse:collapse}}td,th{{border:1px solid;padding:.25rem .5rem}}</style><main aria-label=\"工作区文档\"><p><small>{}</small></p>{document}</main></html>", escape_text(title))).into_response()
    } else if download {
        let name = relative
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file");
        let disposition = format!("attachment; filename*=UTF-8''{}", opencode::encode(name));
        (
            [
                (header::CONTENT_TYPE, "application/octet-stream"),
                (header::CONTENT_DISPOSITION, disposition.as_str()),
            ],
            bytes,
        )
            .into_response()
    } else {
        ([(header::CONTENT_TYPE, content_type)], bytes).into_response()
    };
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

fn escape_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn forbidden() -> ApiError {
    error(StatusCode::FORBIDDEN, "此文件不在可预览的工作区范围内")
}

fn file_error(cause: io::Error) -> ApiError {
    match cause.kind() {
        io::ErrorKind::PermissionDenied => forbidden(),
        io::ErrorKind::NotFound => error(StatusCode::NOT_FOUND, "找不到工作区文件"),
        _ => error(StatusCode::BAD_REQUEST, "无法读取工作区文件"),
    }
}

#[cfg(test)]
#[test]
fn file_link_respects_native_path_separators() {
    let href = file_link("ses_example", r"docs\sample.png").unwrap();
    #[cfg(windows)]
    assert!(href.ends_with("docs%2Fsample.png"));
    #[cfg(not(windows))]
    assert!(href.ends_with("docs%5Csample.png"));
}
