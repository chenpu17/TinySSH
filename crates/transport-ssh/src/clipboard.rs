//! 仅通过同一 SFTP 通道创建临时私有目录、写入图片。路径由内核生成。
//! 不向交互 Shell 拼接命令，也不对已有目录执行 chmod。
use super::*;
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, OpenFlags},
};

fn io(e: impl std::fmt::Display) -> Error {
    Error::Io(e.to_string())
}
fn unsafe_path() -> Error {
    Error::InvalidInput("无法确认远端图片目录或文件的安全性，已停止操作".into())
}

fn parent(path: &str) -> Result<&str> {
    let (dir, name) = path.rsplit_once('/').ok_or_else(unsafe_path)?;
    let token =
        |s: &str| s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    if !dir.strip_prefix("/tmp/tinyssh-").is_some_and(token)
        || !name.strip_suffix(".png").is_some_and(token)
    {
        return Err(unsafe_path());
    }
    Ok(dir)
}

fn check_tmp(attrs: &FileAttributes) -> Result<()> {
    // 多用户临时目录必须是 root 所有且带 sticky bit，拒绝非目录或无粘滞位。
    if attrs.file_type().is_dir()
        && attrs.uid == Some(0)
        && attrs.permissions.is_some_and(|m| m & 0o1000 != 0)
    {
        Ok(())
    } else {
        Err(unsafe_path())
    }
}

fn check_root_owned_dir(attrs: &FileAttributes) -> Result<()> {
    // macOS `/tmp -> private/tmp` 的中间父目录 `/private` 必须是 root 所有且非组/全局可写。
    if attrs.file_type().is_dir()
        && attrs.uid == Some(0)
        && attrs.permissions.is_some_and(|m| m & 0o0022 == 0)
    {
        Ok(())
    } else {
        Err(unsafe_path())
    }
}

fn private_owner(attrs: &FileAttributes, dir: bool) -> Result<u32> {
    let (kind, mode) = if dir {
        (attrs.file_type().is_dir(), 0o700)
    } else {
        (attrs.file_type().is_file(), 0o600)
    };
    if !kind || attrs.permissions.map(|v| v & 0o7777) != Some(mode) {
        return Err(unsafe_path());
    }
    attrs.uid.ok_or_else(unsafe_path)
}

async fn open(channel: &SshChannel) -> Result<RawSftpSession> {
    let s = RawSftpSession::new(channel.sftp_stream().await?);
    sftp_step(s.init(), io).await?;
    let tmp = sftp_step(s.lstat("/tmp"), io).await?.attrs;
    if tmp.file_type().is_symlink() {
        // 兼容 macOS 远端主机：`/tmp` 是系统创建的符号链接指向 `private/tmp`。
        // 仅放行 root 所有的 `/tmp` 软链指向 `private/tmp` 或 `/private/tmp`，
        // 且同时核验 `/private` 为 root 所有不可写目录、`/private/tmp` 为 root + sticky 目录。
        if tmp.uid != Some(0) {
            return Err(unsafe_path());
        }
        let target = sftp_step(s.readlink("/tmp"), io)
            .await?
            .files
            .into_iter()
            .next()
            .map(|f| f.filename)
            .ok_or_else(unsafe_path)?;
        if target != "private/tmp" && target != "/private/tmp" {
            return Err(unsafe_path());
        }
        check_root_owned_dir(&sftp_step(s.lstat("/private"), io).await?.attrs)?;
        check_tmp(&sftp_step(s.lstat("/private/tmp"), io).await?.attrs)?;
    } else {
        check_tmp(&tmp)?;
    }
    Ok(s)
}

pub(super) async fn upload(
    channel: &SshChannel,
    path: &str,
    bytes: &[u8],
    valid: &(dyn Fn() -> bool + Send + Sync),
) -> Result<u32> {
    let dir = parent(path)?;
    let s = open(channel).await?;
    if !valid() {
        return Err(unsafe_path());
    }
    let mut attrs = FileAttributes::empty();
    attrs.permissions = Some(0o700);
    sftp_step(s.mkdir(dir, attrs), io).await?;
    let mut created = false;
    let result = async {
        let uid = private_owner(&sftp_step(s.lstat(dir), io).await?.attrs, true)?;
        let mut attrs = FileAttributes::empty();
        attrs.permissions = Some(0o600);
        let flags = OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE;
        let h = sftp_step(s.open(path, flags, attrs), io).await?.handle;
        created = true;
        let write = async {
            let file = sftp_step(s.fstat(&h), io).await?.attrs;
            if private_owner(&file, false)? != uid {
                return Err(unsafe_path());
            }
            for (index, chunk) in bytes.chunks(32768).enumerate() {
                if !valid() {
                    return Err(unsafe_path());
                }
                sftp_step(s.write(&h, (index * 32768) as u64, chunk.to_vec()), io).await?;
            }
            let meta = sftp_step(s.fstat(&h), io).await?.attrs;
            if !valid()
                || meta.size != Some(bytes.len() as u64)
                || private_owner(&meta, false)? != uid
            {
                return Err(unsafe_path());
            }
            Ok(uid)
        }
        .await;
        sftp_step(s.close(h), io).await?;
        write
    }
    .await;
    if let Err(e) = &result {
        if created {
            let _ = sftp_step(s.remove(path), io).await;
        }
        if sftp_step(s.rmdir(dir), io).await.is_err() {
            return Err(Error::Io(format!("{e}，临时目录清理未确认，请检查 {dir}")));
        }
    }
    result
}

pub(super) async fn remove(
    channel: &SshChannel,
    path: &str,
    uid: u32,
    size: u64,
    digest: [u8; 32],
    valid: &(dyn Fn() -> bool + Send + Sync),
) -> Result<()> {
    let dir = parent(path)?;
    let s = open(channel).await?;
    let d = sftp_step(s.lstat(dir), io).await?.attrs;
    if private_owner(&d, true)? != uid {
        return Err(unsafe_path());
    }
    let f = sftp_step(s.lstat(path), io).await?.attrs;
    if private_owner(&f, false)? != uid || f.size != Some(size) || !valid() {
        return Err(unsafe_path());
    }
    // 文件名、属主、权限和大小相同也可能是后来替换的文件。
    // 仅显式撤回时流式核对，不缓存远端内容，不跟随异常长度。
    let handle = sftp_step(s.open(path, OpenFlags::READ, FileAttributes::empty()), io)
        .await?
        .handle;
    let verify = async {
        use sha2::{Digest, Sha256};
        let before = sftp_step(s.fstat(&handle), io).await?.attrs;
        if private_owner(&before, false)? != uid
            || before.size != Some(size)
            || size > 8 * 1024 * 1024
        {
            return Err(unsafe_path());
        }
        let mut hash = Sha256::new();
        let mut offset = 0;
        while offset < size {
            if !valid() {
                return Err(unsafe_path());
            }
            let len = (size - offset).min(32768) as u32;
            let bytes = sftp_step(s.read(&handle, offset, len), io).await?.data;
            if bytes.is_empty() || bytes.len() > len as usize {
                return Err(unsafe_path());
            }
            offset += bytes.len() as u64;
            hash.update(&bytes);
        }
        if <[u8; 32]>::from(hash.finalize()) != digest {
            return Err(unsafe_path());
        }
        Ok(())
    }
    .await;
    sftp_step(s.close(handle), io).await?;
    verify?;
    let final_dir = sftp_step(s.lstat(dir), io).await?.attrs;
    let final_file = sftp_step(s.lstat(path), io).await?.attrs;
    if private_owner(&final_dir, true)? != uid
        || private_owner(&final_file, false)? != uid
        || final_file.size != Some(size)
        || !valid()
    {
        return Err(unsafe_path());
    }
    sftp_step(s.remove(path), io).await?;
    // 只尝试删除已空的目录。即使多了其他文件也绝不递归。
    sftp_step(s.rmdir(dir), io).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_clipboard_paths() {
        let id = "a".repeat(32);
        let dir = format!("/tmp/tinyssh-{id}");
        assert_eq!(parent(&format!("{dir}/{id}.png")).unwrap(), dir);
        for path in [
            format!("{dir}.png"),
            format!("{dir}/../{id}.png"),
            format!("{dir}/{id}.png\n"),
            format!("{dir}/extra/{id}.png"),
        ] {
            assert!(parent(&path).is_err());
        }
    }
    #[test]
    fn verify_types_owners_and_modes() {
        let mut a = FileAttributes::empty();
        a.uid = Some(0);
        a.permissions = Some(0o041777);
        check_tmp(&a).unwrap();
        a.uid = Some(1000);
        assert!(check_tmp(&a).is_err());
        a.uid = Some(0);
        a.permissions = Some(0o040777);
        assert!(check_tmp(&a).is_err());
        a.permissions = Some(0o120700);
        assert!(private_owner(&a, true).is_err());
        a.permissions = Some(0o040700);
        assert_eq!(private_owner(&a, true).unwrap(), 0);
        a.permissions = Some(0o100640);
        assert!(private_owner(&a, false).is_err());
        a.permissions = Some(0o100600);
        assert_eq!(private_owner(&a, false).unwrap(), 0);
        a.uid = None;
        assert!(private_owner(&a, false).is_err());

        // macOS /private 父目录校验：仅允许 root 所有且非组/全局可写的真实目录
        let mut p = FileAttributes::empty();
        p.uid = Some(0);
        p.permissions = Some(0o040755);
        check_root_owned_dir(&p).unwrap();
        p.permissions = Some(0o040775);
        assert!(check_root_owned_dir(&p).is_err());
        p.permissions = Some(0o040757);
        assert!(check_root_owned_dir(&p).is_err());
        p.uid = Some(501);
        p.permissions = Some(0o040755);
        assert!(check_root_owned_dir(&p).is_err());
    }
}
