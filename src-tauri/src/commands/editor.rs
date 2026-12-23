//! 只有用户确认后才创建本机副本。轮询与停止只接受随机令牌，不接受本机路径。
use super::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
struct Edit {
    token: String,
    sid: String,
    remote: String,
    local: std::path::PathBuf,
    baseline: String,
    revision: String,
    last: Option<[u8; 32]>,
    epoch: u64,
    paused: bool,
}
static ACTIVE: tokio::sync::Mutex<Option<Edit>> = tokio::sync::Mutex::const_new(None);
fn remove_clean_copy_paths(local: &std::path::Path, baseline: &str) -> bool {
    if !local_text(local).is_ok_and(|v| v == baseline) || std::fs::remove_file(local).is_err() {
        return false;
    }
    if let Some(dir) = local.parent() {
        let _ = std::fs::remove_dir(dir);
    }
    true
}

fn remove_clean_copy(e: &Edit) -> bool {
    remove_clean_copy_paths(&e.local, &e.baseline)
}

async fn remove_clean_copy_async(local: std::path::PathBuf, baseline: String) -> bool {
    tokio::task::spawn_blocking(move || remove_clean_copy_paths(&local, &baseline))
        .await
        .unwrap_or(false)
}

fn create_local_copy(baseline: &str) -> Result<std::path::PathBuf> {
    let dir = tempfile::Builder::new()
        .prefix("tinyssh-edit-")
        .tempdir()
        .map_err(io)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).map_err(io)?;
    }
    // 固定文本扩展名，绝不按远端文件类型启动程序。
    let local = dir.path().join("document.txt");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&local)
        .map_err(io)?
        .write_all(baseline.as_bytes())
        .map_err(io)?;
    let _ = dir.keep();
    Ok(local)
}

async fn read_local_text_async(path: std::path::PathBuf) -> Result<String> {
    tokio::task::spawn_blocking(move || local_text(&path))
        .await
        .map_err(|e| Error::Io(format!("读取本机副本任务中止：{e}")))?
}

fn finish_editor(slot: &mut Option<Edit>) {
    if let Some(edit) = slot.take() {
        // 冲突、未确认写入以及无法核实内容的副本都交给用户处理。
        if edit.paused || edit.last.is_some() || !remove_clean_copy(&edit) {
            tracing::warn!("编辑副本未确认同步，保留本地文件");
        }
    }
}

pub(crate) async fn close_editor() {
    // 网络写入期间不抢删副本，也不让无响应的远端阻塞退出。
    if let Ok(mut slot) =
        tokio::time::timeout(std::time::Duration::from_secs(2), ACTIVE.lock()).await
    {
        if let Some(edit) = slot.take() {
            let clean = !edit.paused
                && edit.last.is_none()
                && remove_clean_copy_async(edit.local, edit.baseline).await;
            if !clean {
                tracing::warn!("编辑副本未确认同步，保留本地文件");
            }
        }
    } else {
        tracing::warn!("远端编辑尚未结束，保留本地副本");
    }
}

pub(crate) fn try_close_editor() {
    if let Ok(mut slot) = ACTIVE.try_lock() {
        finish_editor(&mut slot);
    }
}

fn io(e: std::io::Error) -> Error {
    Error::Io(e.to_string())
}
fn local_text(path: &std::path::Path) -> Result<String> {
    let invalid = || Error::InvalidInput("副本必须为 1 MiB 以内的 UTF-8 普通文本".into());
    let meta = std::fs::symlink_metadata(path).map_err(io)?;
    if !meta.is_file() || meta.len() > 1048576 {
        return Err(invalid());
    }
    let mut body = String::new();
    std::fs::File::open(path)
        .map_err(io)?
        .take(1048577)
        .read_to_string(&mut body)
        .map_err(io)?;
    if body.len() > 1048576 || body.contains('\0') {
        return Err(invalid());
    }
    Ok(body)
}
#[tauri::command]
pub(crate) async fn remote_editor(
    state: ApiState<'_>,
    op: String,
    sid: String,
    path: String,
    token: String,
) -> CmdResult<Value> {
    let invalid = || Error::InvalidInput("编辑已停止或连接已变更".into());
    if op == "preview" {
        let snap = state.api.remote_text(&sid, &path, None).await?;
        return Ok(
            json!({"text":snap.text,"token":snap.revision,"editable":snap.editable && state.api.edit_epoch(&sid).is_ok()}),
        );
    }
    let mut slot = ACTIVE.lock().await;
    if op == "start" {
        if slot.is_some() {
            return Err(Error::InvalidInput("请先结束已有编辑".into()).into());
        }
        let epoch = state.api.edit_epoch(&sid)?;
        let snap = state.api.remote_text(&sid, &path, None).await?;
        if !snap.editable || token != snap.revision || state.api.edit_epoch(&sid)? != epoch {
            return Err(Error::InvalidInput("远端已修改，请重新预览".into()).into());
        }
        let baseline = snap.text;
        let baseline_copy = baseline.clone();
        let local = tokio::task::spawn_blocking(move || create_local_copy(&baseline_copy))
            .await
            .map_err(|e| Error::Io(format!("创建本机副本任务中止：{e}")))??;
        let name = local.to_string_lossy().into_owned();
        if let Err(err) = open_path(name.clone()).await {
            let _ = remove_clean_copy_async(local, baseline).await;
            return Err(err);
        }
        let token = uuid::Uuid::new_v4().to_string();
        let result = json!({"token":token,"local":name});
        *slot = Some(Edit {
            sid,
            token,
            local,
            remote: path,
            baseline,
            revision: snap.revision,
            last: None,
            epoch,
            paused: false,
        });
        return Ok(result);
    }
    let e = slot
        .as_mut()
        .filter(|e| e.token == token && e.sid == sid && e.remote == path)
        .ok_or_else(invalid)?;
    if op == "stop" {
        let deleted = remove_clean_copy_async(e.local.clone(), e.baseline.clone()).await;
        *slot = None;
        return Ok(json!({"kept":!deleted}));
    }
    if op == "retry" && e.paused {
        // A transient local rename must not bypass the two stable reads, epoch or revision checks.
        e.last = None;
    } else if op != "sync" || e.paused {
        return Err(invalid().into());
    }
    e.paused = true;
    if state.api.edit_epoch(&sid)? != e.epoch {
        return Err(invalid().into());
    }
    let body = read_local_text_async(e.local.clone()).await?;
    let mut saved = false;
    if body == e.baseline {
        e.last = None;
    } else {
        let hash: [u8; 32] = Sha256::digest(body.as_bytes()).into();
        // 连续两次一致，避免编辑器先 truncate 再写入的中间态。
        if e.last == Some(hash) {
            if body.is_empty() {
                return Err(Error::InvalidInput("为避免误清空文件，已暂停回写".into()).into());
            }
            let updated = state
                .api
                .remote_text(&sid, &path, Some((&e.revision, &body)))
                .await?;
            e.revision = updated.revision;
            e.baseline = body;
            e.last = None;
            saved = true;
        } else {
            e.last = Some(hash)
        }
    }
    e.paused = false;
    Ok(json!({"saved":saved,"pending":e.last.is_some()}))
}

/// 对话链接只允许静态文件。类型由内容判定，绝不向 WebView 透传远端 MIME 或 URL。
fn preview_payload(bytes: Vec<u8>) -> Result<Value> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use imagesize::ImageType;
    let invalid = || {
        Error::InvalidInput(
            "仅支持 1 MiB 以内的 UTF-8 文本或 8 MiB 以内的 PNG、JPEG、GIF、WebP 图片".into(),
        )
    };
    let mime = match imagesize::image_type(&bytes) {
        Ok(ImageType::Png) => "image/png",
        Ok(ImageType::Jpeg) => "image/jpeg",
        Ok(ImageType::Gif) => "image/gif",
        Ok(ImageType::Webp) => "image/webp",
        _ => {
            if bytes.len() > 1 << 20 || bytes.contains(&0) {
                return Err(invalid());
            }
            return Ok(json!({"text": String::from_utf8(bytes).map_err(|_| invalid())?}));
        }
    };
    let size = imagesize::blob_size(&bytes).map_err(|_| invalid())?;
    if size.width == 0
        || size.height == 0
        || size.width.saturating_mul(size.height) > 24_000_000
        || size.width.max(size.height) > 16384
    {
        return Err(Error::InvalidInput("图片尺寸超出预览范围".into()));
    }
    Ok(
        json!({"image":format!("data:{mime};base64,{}", STANDARD.encode(bytes)), "width": size.width, "height": size.height}),
    )
}

#[tauri::command]
pub(crate) async fn preview_file(
    state: ApiState<'_>,
    sid: String,
    path: String,
) -> CmdResult<Value> {
    Ok(preview_payload(state.api.preview_file(&sid, &path).await?)?)
}

#[test]
fn preview_formats_and_bounds() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=").unwrap();
    let result = preview_payload(png.clone()).unwrap();
    assert_eq!(result["width"], 1);
    assert!(result["image"]
        .as_str()
        .unwrap()
        .starts_with("data:image/png;base64,"));
    png[16..20].copy_from_slice(&u32::MAX.to_be_bytes());
    assert!(preview_payload(png).is_err());
    assert!(preview_payload(vec![0, 1]).is_err());
    assert!(preview_payload(vec![b'x'; (1 << 20) + 1]).is_err());
    assert_eq!(
        preview_payload("测试".as_bytes().to_vec()).unwrap()["text"],
        "测试"
    );
    assert_eq!(preview_payload(vec![]).unwrap()["text"], "");
}

#[tokio::test]
async fn editor_exit_only_removes_verified_clean_copies() {
    let root = tempfile::tempdir().unwrap();
    for (content, paused, pending, kept) in [
        ("saved", false, false, false),
        ("edited", false, false, true),
        ("saved", true, false, true),
        ("saved", false, true, true),
        ("", false, false, true),
    ] {
        let dir = root.path().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let local = dir.join("document.txt");
        std::fs::write(&local, content).unwrap();
        *ACTIVE.lock().await = Some(Edit {
            token: String::new(),
            sid: String::new(),
            remote: String::new(),
            local: local.clone(),
            baseline: "saved".into(),
            revision: String::new(),
            last: pending.then_some([1; 32]),
            epoch: 1,
            paused,
        });
        close_editor().await;
        try_close_editor();
        assert!(ACTIVE.lock().await.is_none());
        assert_eq!(local.exists(), kept);
        assert_eq!(dir.exists(), kept);
    }
}
