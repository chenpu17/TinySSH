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
        let dir = tempfile::Builder::new()
            .prefix("tinyssh-edit-")
            .tempdir()
            .map_err(io)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))
                .map_err(io)?;
        }
        // 固定文本扩展名，绝不按远端文件类型启动程序。
        let local = dir.path().join("document.txt");
        std::fs::File::create_new(&local)
            .map_err(io)?
            .write_all(baseline.as_bytes())
            .map_err(io)?;
        let name = local.to_string_lossy().into_owned();
        open_path(name.clone()).await?;
        let _ = dir.keep();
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
        let clean = local_text(&e.local).is_ok_and(|v| v == e.baseline);
        let deleted = clean && std::fs::remove_file(&e.local).is_ok();
        if deleted {
            if let Some(dir) = e.local.parent() {
                let _ = std::fs::remove_dir(dir);
            }
        }
        *slot = None;
        return Ok(json!({"kept":!deleted}));
    }
    if op != "sync" || e.paused {
        return Err(invalid().into());
    }
    e.paused = true;
    if state.api.edit_epoch(&sid)? != e.epoch {
        return Err(invalid().into());
    }
    let body = local_text(&e.local)?;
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
