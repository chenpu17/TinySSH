//! 仅在同一个 SFTP 通道内完成校验、暂存和原子替换。绝不先移走原件。
use super::*;
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, OpenFlags, Packet, StatusCode},
};
use session_api::transport::TextSnapshot;
use sha2::{Digest, Sha256};

const MAX: usize = 1024 * 1024;
const RENAME: &str = "posix-rename@openssh.com";
const LINK: &str = "hardlink@openssh.com";
const SYNC: &str = "fsync@openssh.com";

fn invalid() -> Error {
    Error::InvalidInput("仅支持 1 MiB 以内的 UTF-8 普通文本文件".into())
}
fn changed() -> Error {
    Error::InvalidInput("远端内容或权限已更改，已停止回写".into())
}
fn io(e: impl std::fmt::Display) -> Error {
    Error::Io(e.to_string())
}

pub(super) struct Editor {
    s: RawSftpSession,
    atomic: bool,
    sync: bool,
}
impl Editor {
    pub(super) async fn open(channel: &SshChannel) -> Result<Self> {
        let s = RawSftpSession::new(channel.sftp_stream().await?);
        let v = sftp_step(s.init(), io).await?;
        let supports = |k: &str| v.extensions.get(k).is_some_and(|v| v == "1");
        Ok(Self {
            s,
            atomic: supports(RENAME) && supports(LINK),
            sync: supports(SYNC),
        })
    }
    pub(super) async fn bytes(
        &self,
        path: &str,
        limit: usize,
    ) -> Result<(Vec<u8>, FileAttributes)> {
        let invalid =
            || Error::InvalidInput(format!("只支持不超过 {} MiB 的普通文件", limit >> 20));
        let s = &self.s;
        let l = sftp_step(s.lstat(path), io).await?.attrs;
        let size = l.size.filter(|n| *n <= limit as u64).ok_or_else(invalid)?;
        if !l.file_type().is_file() {
            return Err(invalid());
        }
        let h = sftp_step(s.open(path, OpenFlags::READ, FileAttributes::empty()), io)
            .await?
            .handle;
        let read_res = async {
            let same = |m: &FileAttributes| {
                m.size == l.size
                    && m.permissions == l.permissions
                    && m.uid == l.uid
                    && m.gid == l.gid
                    && m.mtime == l.mtime
            };
            if !same(&sftp_step(s.fstat(&h), io).await?.attrs) {
                return Err(changed());
            }
            let mut bytes = Vec::with_capacity(size as usize);
            // 限制异常短读导致的往返次数，单个请求另有超时。
            let mut reads = 0;
            while bytes.len() < size as usize {
                reads += 1;
                if reads > 256 + limit / 32768 {
                    return Err(Error::Io("远端连续短读，已停止读取".into()));
                }
                let offset = bytes.len() as u64;
                let len = (size - offset).min(32768) as u32;
                let chunk = sftp_step(s.read(&h, offset, len), io).await?.data;
                if chunk.is_empty() || chunk.len() > len as usize {
                    return Err(changed());
                }
                bytes.extend(chunk);
            }
            if !same(&sftp_step(s.fstat(&h), io).await?.attrs) {
                return Err(changed());
            }
            Ok(bytes)
        }
        .await;
        match read_res {
            Ok(bytes) => {
                sftp_step(s.close(h), io).await?;
                Ok((bytes, l))
            }
            Err(err) => {
                let _ = sftp_step(s.close(h), io).await;
                Err(err)
            }
        }
    }
    pub(super) async fn read(&self, path: &str) -> Result<TextSnapshot> {
        let (bytes, l) = self.bytes(path, MAX).await?;
        if bytes.contains(&0) {
            return Err(invalid());
        }
        let mode = l.permissions.unwrap_or_default() & 0o7777;
        let editable = self.atomic && mode & 0o7200 == 0o200 && l.uid.is_some() && l.gid.is_some();
        let revision = format!(
            "{:x}:{:?}:{:?}:{mode}:{:?}",
            Sha256::digest(&bytes),
            l.uid,
            l.gid,
            l.mtime
        );
        Ok(TextSnapshot {
            text: String::from_utf8(bytes).map_err(|_| invalid())?,
            revision,
            editable,
            uid: l.uid,
            gid: l.gid,
            mode,
        })
    }
    pub(super) async fn replace(
        &self,
        path: &str,
        expected: &str,
        text: &str,
        valid: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<TextSnapshot> {
        let disconnected = || Error::InvalidInput("连接或写入权限已变更，请重新预览".into());
        if !valid() {
            return Err(disconnected());
        }
        if text.len() > MAX || text.is_empty() || text.contains('\0') {
            return Err(invalid());
        }
        let before = self.read(path).await?;
        if expected != before.revision {
            return Err(changed());
        }
        if !before.editable {
            return Err(Error::InvalidInput("该服务器或文件仅支持预览".into()));
        }
        let s = &self.s;
        let dir = path.rsplit_once('/').ok_or_else(invalid)?.0;
        let temp = format!("{dir}/.tinyssh-{}", uuid::Uuid::new_v4());
        let backup = format!("{temp}.orig");
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(0o600);
        let h = sftp_step(
            s.open(
                &temp,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                attrs,
            ),
            io,
        )
        .await?
        .handle;
        let mut open_handle = Some(h);
        let mut rename_sent = false;
        let result = async {
            {
                let h = open_handle.as_deref().expect("handle open");
                let info = sftp_step(s.fstat(h), io).await?.attrs;
                // 仅要求属主一致；辅助组（如 www-data/docker）文件新建暂存会先落主 gid，
                // 通过下方 fsetstat(uid, gid) 还原属组并在关句柄后由 staged 复核。
                if info.uid != before.uid || info.permissions.map(|m| m & 0o7777) != Some(0o600) {
                    return Err(changed());
                }
                for (i, chunk) in text.as_bytes().chunks(32768).enumerate() {
                    sftp_step(s.write(h, (i * 32768) as u64, chunk.to_vec()), io).await?;
                }
                let mut attrs = FileAttributes::empty();
                attrs.permissions = Some(before.mode);
                if info.gid != before.gid {
                    attrs.uid = before.uid;
                    attrs.gid = before.gid;
                }
                sftp_step(s.fsetstat(h, attrs), io).await.map_err(|e| {
                    if info.gid != before.gid {
                        changed()
                    } else {
                        e
                    }
                })?;
                if self.sync {
                    sftp_step(s.fsync(h), io).await?;
                }
            }
            if let Some(h) = open_handle.take() {
                sftp_step(s.close(h), io).await?;
            }
            let staged = self.read(&temp).await?;
            if staged.text != text
                || staged.mode != before.mode
                || staged.uid != before.uid
                || staged.gid != before.gid
            {
                return Err(changed());
            }
            if !valid() {
                return Err(disconnected());
            }
            // 保留原 inode，掉线或提交结果不明时给出找回路径。SFTP 不提供条件替换。
            sftp_step(s.hardlink(path, &backup), io)
                .await
                .map_err(|e| Error::Io(format!("{e}，请检查 {backup}")))?;
            let recover = || Error::Io(format!("远端可能已变更，请核对 {path} 和原件 {backup}"));
            if self.read(&backup).await.map_err(|_| recover())?.revision != expected
                || self.read(path).await.map_err(|_| recover())?.revision != expected
            {
                // 其他进程可能刚刚替换原路径，此时备份可能是原件的唯一链接。
                return Err(recover());
            }
            let mut payload = Vec::new();
            for p in [temp.as_str(), path] {
                payload.extend_from_slice(&(p.len() as u32).to_be_bytes());
                payload.extend_from_slice(p.as_bytes());
            }
            // 所有读写都在同一 SFTP 通道完成，最终提交前再次检查会话是否仍有效。
            if !valid() {
                return Err(recover());
            }
            rename_sent = true;
            let packet = sftp_step(s.extended(RENAME, payload), io)
                .await
                .map_err(|_| recover())?;
            if !matches!(packet,Packet::Status(status) if status.status_code==StatusCode::Ok) {
                return Err(recover());
            }
            if self.read(&backup).await.map_err(|_| recover())?.revision != expected
                || self.read(path).await.map_err(|_| recover())?.revision != staged.revision
            {
                return Err(recover());
            }
            sftp_step(s.remove(&backup), io)
                .await
                .map_err(|_| recover())?;
            Ok(staged)
        }
        .await;
        // 发起替换后暂存路径可能已被复用，保留原件核对提示，不再按路径清理。
        if let Err(error) = result {
            if let Some(h) = open_handle.take() {
                let _ = sftp_step(s.close(h), io).await;
            }
            if !rename_sent && sftp_step(s.remove(&temp), io).await.is_err() {
                return Err(Error::Io(format!(
                    "{error}，无法确认远端暂存文件已清理，请检查 {temp}"
                )));
            }
            return Err(error);
        }
        result
    }
}
