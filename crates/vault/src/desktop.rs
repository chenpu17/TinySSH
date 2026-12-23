//! 桌面预发布通道：独立写库，启动时读取正式库的一致快照。
pub mod portable;
pub mod reconcile;
use super::*;
use rusqlite::{OpenFlags, OptionalExtension};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

pub fn beta_channel() -> bool {
    // 任何预发布版都不能打开默认正式库进行写入。
    !env!("CARGO_PKG_VERSION_PRE").is_empty()
}

pub fn default_db(home: &Path) -> Result<PathBuf> {
    if beta_channel() {
        beta_db(home)
    } else {
        Ok(home.join(".tinyssh/tinyssh.db"))
    }
}

fn beta_db(home: &Path) -> Result<PathBuf> {
    let dir = home.join(".tinyssh-beta");
    let stable = home.join(".tinyssh");
    let db = dir.join("tinyssh.db");
    // 必须在打开可写 SQLite 连接之前拦截。文件硬链接会绕过按路径取得的写锁。
    let same = |a: &Path, b: &Path| -> std::io::Result<bool> {
        Ok(a.try_exists()? && b.try_exists()? && same_file::is_same_file(a, b)?)
    };
    let check = |a: &Path, b: &Path| -> Result<()> {
        if (a.is_symlink() && !a.exists()) || same(a, b).unwrap_or(true) {
            return Err(Error::Storage(format!(
                "无法确认 Beta 与正式版的数据库相互独立，请检查路径 {}",
                a.display()
            )));
        }
        Ok(())
    };
    check(&dir, &stable)?;
    check(&db, &stable.join("tinyssh.db"))?;
    Ok(db)
}

#[derive(Default, Clone, Copy, serde::Serialize)]
pub struct SyncReport {
    pub added: usize,
    pub updated: usize,
    pub conflicts: usize,
    pub needs_password: i64,
}

// 白名单只包含连接配置。时间戳不足以分辨同一毫秒内的两次写入。
const HOST: &str = "id,name,group_id,address,port,username,auth_type,identity_id,jump_host_id,
 tags_json,created_at,updated_at,host_fingerprint,charset,shell_integration,startup_command";
const IDENTITY: &str = "id,label,kind,public_key,fingerprint,secret_blob,created_at,updated_at";

fn digest(row: &str) -> String {
    hex::encode(Sha256::digest(row.as_bytes()))
}

fn conflict() -> Error {
    Error::Storage("无法验证主机或凭据，已取消本次同步".into())
}

fn decrypt(key: &[u8; 32], id: &str, encoded: &str) -> Result<Zeroizing<Vec<u8>>> {
    let blob = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| conflict())?;
    open_identity(key, id, &blob).map_err(|_| conflict())
}

fn field(row: &[serde_json::Value], i: usize) -> Result<&str> {
    row.get(i).and_then(|v| v.as_str()).ok_or_else(conflict)
}

// json_array / json_extract 的列名来自固定白名单。整行参数绑定，NULL 与空串分开。
fn read_row(db: &Connection, table: &str, cols: &str, id: &str) -> Result<Option<String>> {
    db.query_row(
        &format!("SELECT json_array({cols},deleted_at) FROM {table} WHERE id=?1"),
        [id],
        |r| r.get(0),
    )
    .optional()
    .map_err(db_err)
}

fn write_row(db: &Connection, table: &str, cols: &str, json: &str) -> Result<()> {
    let values = cols
        .split(',')
        .enumerate()
        .map(|(i, _)| format!("json_extract(?1,'$[{i}]')"))
        .collect::<Vec<_>>()
        .join(",");
    let updates = cols
        .split(',')
        .skip(1)
        .map(|c| format!("{c}=excluded.{c}"))
        .collect::<Vec<_>>()
        .join(",");
    db.execute(&format!("INSERT INTO {table} ({cols}) VALUES ({values}) ON CONFLICT(id) DO UPDATE SET {updates}"),
        [json]).map_err(db_err)?;
    Ok(())
}

impl Vault {
    fn source_key(&self, source: &Connection) -> Result<Zeroizing<[u8; 32]>> {
        if std::env::var("TINYSSH_MASTER_KEY")
            .unwrap_or_default()
            .trim()
            .is_empty()
            && std::env::var("TINYSSH_MASTER_PASSPHRASE").is_ok_and(|p| !p.is_empty())
        {
            master_key_for_db_with(source, &KeyringStore)
        } else {
            Ok(self.master.clone())
        }
    }

    /// 只在默认桌面 Beta 库上调用。显式指定库的开发、测试、恢复流程不接触个人库。
    pub fn sync_stable(&self, path: &Path) -> Result<Option<SyncReport>> {
        if !path.try_exists().map_err(|_| conflict())? {
            return Ok(None);
        }
        let mut conn =
            Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(db_err)?;
        conn.pragma_update(None, "trusted_schema", false)
            .map_err(db_err)?;
        let source = conn.transaction().map_err(db_err)?;
        let version: u32 = source
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(db_err)?;
        if !(9..=SCHEMA_VERSION).contains(&version) {
            return Err(conflict());
        }
        // 空库可能还没有口令盐。不要在只读连接上尝试初始化。
        let has_data: bool = source
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM hosts WHERE deleted_at IS NULL AND id!='local')
             OR EXISTS(SELECT 1 FROM identities WHERE deleted_at IS NULL)",
                [],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        if !has_data {
            return Ok(Some(SyncReport::default()));
        }
        // 系统钥匙串和直接指定的密钥相同。口令派生时两库的随机盐各自独立。
        let key = self.source_key(&source)?;
        let mut beta = self.conn.lock().unwrap();
        let tx = beta.transaction().map_err(db_err)?;
        // 口令覆盖有误时，不向已有 Beta 库写入由另一把主密钥加密的记录。
        if let Some((iid, blob)) = tx
            .query_row(
                "SELECT id,secret_blob FROM identities WHERE deleted_at IS NULL LIMIT 1",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(db_err)?
        {
            decrypt(&self.master, &iid, &blob)?;
        }
        tx.execute_batch("PRAGMA defer_foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS beta_import (
              kind TEXT NOT NULL, id TEXT NOT NULL, source_hash TEXT NOT NULL, local_hash TEXT NOT NULL,
              PRIMARY KEY(kind,id));").map_err(db_err)?;
        let mut report = SyncReport::default();
        let baseline = |kind: &str, id: &str| -> Result<Option<(String, String)>> {
            tx.query_row(
                "SELECT source_hash,local_hash FROM beta_import WHERE kind=?1 AND id=?2",
                params![kind, id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(db_err)
        };
        let remember = |kind: &str, id: &str, src: &str, local: &str| -> Result<()> {
            tx.execute(
                "INSERT OR REPLACE INTO beta_import VALUES(?1,?2,?3,?4)",
                params![kind, id, digest(src), digest(local)],
            )
            .map_err(db_err)?;
            Ok(())
        };
        // 已被 Beta 删除、编辑或独立创建的行不能被同 ID 的来源配置覆盖。
        // 先判定跳板与凭据依赖，再写主机，避免引用不同账户或错误跳板。
        let mut identities = HashSet::new();
        let mut unreadable = HashSet::new();
        let mut passwords = Vec::new();
        let mut keys = source
            .prepare(&format!(
                "SELECT json_array({IDENTITY},deleted_at) FROM identities
            WHERE deleted_at IS NULL AND (kind!='password' OR id IN
              (SELECT identity_id FROM hosts WHERE deleted_at IS NULL AND id!='local'))"
            ))
            .map_err(db_err)?;
        for json in keys
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(db_err)?
        {
            let json = json.map_err(db_err)?;
            let mut row: Vec<serde_json::Value> =
                serde_json::from_str(&json).map_err(|_| conflict())?;
            let id = field(&row, 0)?.to_owned();
            let local = read_row(&tx, "identities", IDENTITY, &id)?;
            let base = baseline("identity", &id)?;
            match (&local, &base) {
                (Some(l), Some((src_hash, local_hash)))
                    if *local_hash == digest(l) && *src_hash == digest(&json) => {}
                (None, None) => {
                    let password = field(&row, 2)? == "password";
                    let plain = match decrypt(&key, &id, field(&row, 5)?) {
                        Ok(plain) => plain,
                        Err(_) if password => {
                            unreadable.insert(id);
                            continue;
                        }
                        Err(e) => return Err(e),
                    };
                    if password {
                        passwords.push(id.clone());
                    }
                    row[5] = base64::engine::general_purpose::STANDARD
                        .encode(seal_identity(&self.master, &id, &plain))
                        .into();
                    let encoded = serde_json::to_string(&row).map_err(|_| conflict())?;
                    write_row(&tx, "identities", IDENTITY, &encoded)?;
                    let saved = read_row(&tx, "identities", IDENTITY, &id)?.ok_or_else(conflict)?;
                    remember("identity", &id, &json, &saved)?;
                }
                _ => continue,
            }
            identities.insert(id);
        }
        // 全部凭据均不可用时可能用了错误的主密钥，仍需整批回滚。
        if !unreadable.is_empty() && identities.is_empty() {
            return Err(conflict());
        }

        let mut pending = HashMap::new();
        let mut blocked = HashSet::new();
        let mut hosts = source
            .prepare(&format!(
                "SELECT json_array({HOST},deleted_at) FROM hosts
            WHERE deleted_at IS NULL AND id!='local'"
            ))
            .map_err(db_err)?;
        for json in hosts
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(db_err)?
        {
            let json = json.map_err(db_err)?;
            let mut row: Vec<serde_json::Value> =
                serde_json::from_str(&json).map_err(|_| conflict())?;
            let id = field(&row, 0)?.to_owned();
            let local = read_row(&tx, "hosts", HOST, &id)?;
            let base = baseline("host", &id)?;
            // 仅允许密码主机以待补录状态首次导入。绝不清空已有的 Beta 凭据。
            let missing =
                row[6] == "password" && row[7].as_str().is_some_and(|iid| unreadable.contains(iid));
            if missing {
                row[7] = serde_json::Value::Null;
            }
            let changed = match (&local, &base) {
                (None, None) => true,
                (Some(l), Some((src_hash, local_hash))) if *local_hash == digest(l) => {
                    let before: Vec<serde_json::Value> =
                        serde_json::from_str(l).map_err(|_| conflict())?;
                    // 已信任的指纹不能静默替换或清空。
                    if (!before[12].is_null() && before[12] != row[12])
                        || (missing && !before[7].is_null())
                    {
                        blocked.insert(id.clone());
                    }
                    // 来源密码修复后即使主机字段未变，也要恢复关联。
                    *src_hash != digest(&json) || before[7] != row[7]
                }
                _ => {
                    blocked.insert(id.clone());
                    false
                }
            };
            if row[7].as_str().is_some_and(|iid| !identities.contains(iid)) {
                blocked.insert(id.clone());
            }
            pending.insert(
                id,
                (
                    if missing {
                        serde_json::to_string(&row).map_err(|_| conflict())?
                    } else {
                        json.clone()
                    },
                    json,
                    row[8].as_str().map(str::to_owned),
                    local.is_some(),
                    changed,
                ),
            );
        }
        // 每次仅导入原跳板链已经确认的行。缺失、冲突和循环依赖均保留原状。
        let mut ready = HashSet::new();
        loop {
            let count = ready.len();
            for (id, (json, original, jump, existing, changed)) in &pending {
                if blocked.contains(id)
                    || ready.contains(id)
                    || jump.as_ref().is_some_and(|j| !ready.contains(j))
                {
                    continue;
                }
                if *changed {
                    write_row(&tx, "hosts", HOST, json)?;
                    let saved = read_row(&tx, "hosts", HOST, id)?.ok_or_else(conflict)?;
                    remember("host", id, original, &saved)?;
                    if *existing {
                        report.updated += 1;
                    } else {
                        report.added += 1;
                        let favorite: i64 = source.query_row(
                            "SELECT COALESCE((SELECT favorite FROM host_metadata WHERE host_id=?1),0)",
                            [id],
                            |r| r.get(0),
                        ).map_err(db_err)?;
                        if favorite != 0 {
                            tx.execute(
                                "INSERT OR IGNORE INTO host_metadata(host_id,favorite) VALUES(?1,1)",
                                [id],
                            ).map_err(db_err)?;
                        }
                    }
                }
                ready.insert(id.clone());
            }
            if ready.len() == count {
                break;
            }
        }
        // 跳板或目标被本地修改时，源库新建的密码不能变成无主凭据。
        for id in passwords {
            let removed = tx
                .execute(
                    "DELETE FROM identities WHERE id=?1 AND NOT EXISTS
                    (SELECT 1 FROM hosts WHERE identity_id=?1 AND deleted_at IS NULL)",
                    [&id],
                )
                .map_err(db_err)?;
            if removed > 0 {
                tx.execute(
                    "DELETE FROM beta_import WHERE kind='identity' AND id=?1",
                    [&id],
                )
                .map_err(db_err)?;
            }
        }
        report.conflicts = pending.len() - ready.len();
        report.needs_password = tx
            .query_row(
                "SELECT COUNT(*) FROM hosts WHERE deleted_at IS NULL AND id!='local'
             AND auth_type='password' AND identity_id IS NULL",
                [],
                |r| r.get(0),
            )
            .map_err(db_err)?;
        tx.commit().map_err(db_err)?;
        Ok(Some(report))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn vault(path: &Path) -> Vault {
        let lock = VaultLock::acquire(path).unwrap();
        Vault {
            conn: Mutex::new(open(path).unwrap()),
            master: Zeroizing::new([19; 32]),
            _lock: Some(lock),
        }
    }

    pub(super) fn host(id: &str, name: &str) -> HostDraft {
        HostDraft {
            id: Some(id.into()),
            name: name.into(),
            address: "192.0.2.4".into(),
            username: "ops".into(),
            port: Some(22),
            tags: vec!["demo".into()],
            charset: Default::default(),
            auth: AuthDraft::Agent,
            jump_host_id: None,
            shell_integration: Some(true),
            startup_command: None,
        }
    }

    #[test]
    fn prerelease_database_isolation() {
        let temp = tempfile::tempdir().unwrap();
        let path = default_db(temp.path()).unwrap();
        let expected = if env!("CARGO_PKG_VERSION").contains('-') {
            ".tinyssh-beta/tinyssh.db"
        } else {
            ".tinyssh/tinyssh.db"
        };
        assert_eq!(path, temp.path().join(expected));
    }

    #[test]
    fn reject_shared_files_before_opening_either_vault() {
        let dir = tempfile::tempdir().unwrap();
        let path = beta_db(dir.path()).unwrap();
        let stable = dir.path().join(".tinyssh/tinyssh.db");
        std::fs::create_dir_all(stable.parent().unwrap()).unwrap();
        std::fs::write(&stable, b"untouched").unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::hard_link(&stable, &path).unwrap();
        assert!(beta_db(dir.path()).is_err());
        assert_eq!(std::fs::read(&stable).unwrap(), b"untouched");
    }

    #[test]
    fn portable_rejects_wrong_local_key_and_changed_preview() {
        let dir = tempfile::tempdir().unwrap();
        let a = vault(&dir.path().join("a.db"));
        let mut b = vault(&dir.path().join("b.db"));
        let path = dir.path().join("test.tssh");
        let pass = "test migration only";
        let key = IdentityReq::Generate {
            label: "signed".into(),
            kind: KeyKind::Ed25519,
        };
        let saved = a.create_identity(&key).unwrap();
        b.create_identity(&key).unwrap();
        a.upsert_host(&host("edge", "edge")).unwrap();
        a.export_connections(&path, pass).unwrap();
        let first = b.import_connections(&path, pass, None).unwrap();
        assert_eq!(first.credentials.len(), 1);
        assert!(first.credentials[0].contains(&saved.fingerprint));
        b.master = Zeroizing::new([21; 32]);
        assert!(b
            .import_connections(&path, pass, Some(&first.token))
            .is_err());
        b.master = Zeroizing::new([19; 32]);
        b.upsert_host(&host("local-copy", "local-copy")).unwrap();
        assert!(b
            .import_connections(&path, pass, Some(&first.token))
            .is_err());
        assert_eq!(b.list_hosts().unwrap().len(), 1);
        assert!(b.identity_public_key(&saved.id).is_err());
        let second = b.import_connections(&path, pass, None).unwrap();
        assert_eq!(second.skipped.len(), 1);
        b.import_connections(&path, pass, Some(&second.token))
            .unwrap();
        assert_eq!(
            a.identity_public_key(&saved.id).unwrap(),
            b.identity_public_key(&saved.id).unwrap()
        );
    }

    #[test]
    fn portable_repairs_legacy_key_kind_without_modifying_source() {
        use russh::keys::ssh_key::{Algorithm, EcdsaCurve, LineEnding, PrivateKey};
        let dir = tempfile::tempdir().unwrap();
        let a = vault(&dir.path().join("a.db"));
        let b = vault(&dir.path().join("b.db"));
        let private = PrivateKey::random(
            &mut OsRandom10,
            Algorithm::Ecdsa {
                curve: EcdsaCurve::NistP256,
            },
        )
        .unwrap();
        let saved = a
            .create_identity(&IdentityReq::Import {
                label: "test".into(),
                pem: private.to_openssh(LineEnding::LF).unwrap().to_string(),
                passphrase: None,
            })
            .unwrap();
        assert!(matches!(
            a.list_identities().unwrap()[0].kind,
            IdentityKind::Ecdsa
        ));
        a.conn
            .lock()
            .unwrap()
            .execute("UPDATE identities SET kind='ed25519'", [])
            .unwrap();
        let path = dir.path().join("legacy.tssh");
        let pass = "test only passphrase";
        a.export_connections(&path, pass).unwrap();
        assert!(matches!(
            a.list_identities().unwrap()[0].kind,
            IdentityKind::Ed25519
        ));
        let plan = b.import_connections(&path, pass, None).unwrap();
        assert!(plan.credentials[0].contains("ecdsa"));
        assert!(plan.credentials[0].contains(&saved.fingerprint));
        b.import_connections(&path, pass, Some(&plan.token))
            .unwrap();
        assert!(b
            .identity_public_key(&saved.id)
            .unwrap()
            .starts_with("ecdsa-sha2-nistp256 "));
        assert!(matches!(
            b.list_identities().unwrap()[0].kind,
            IdentityKind::Ecdsa
        ));
    }

    #[test]
    fn portable_migration_between_independent_keys() {
        let dir = tempfile::tempdir().unwrap();
        let a = vault(&dir.path().join("a.db"));
        let mut b = vault(&dir.path().join("b.db"));
        b.master = Zeroizing::new([42; 32]);
        let path = dir.path().join("safe.tssh");
        let pass = "long random backup phrase";
        let mut h = host("h1", "edge");
        h.auth = AuthDraft::Password {
            password: "TEST-ONLY-SECRET".into(),
        };
        h.startup_command = Some("echo ignored".into());
        a.upsert_host(&h).unwrap();
        let mut h2 = host("h2", "jumped");
        h2.address = "2001:db8::8".into();
        h2.port = Some(2222);
        h2.jump_host_id = Some("h1".into());
        a.upsert_host(&h2).unwrap();
        a.set_host_fingerprint("h2", "SHA256:target").unwrap();
        let config = dir.path().join("config");
        a.export_ssh_config(&config).unwrap();
        let text = std::fs::read_to_string(&config).unwrap();
        assert!(
            text.contains("ProxyJump edge")
                && !text.contains("SECRET")
                && !text.contains("ignored")
        );
        assert!(a.export_ssh_config(&config).is_err());
        a.export_connections(&path, pass).unwrap();
        assert!(b.import_connections(&path, "wrong", None).is_err());
        let preview = b.import_connections(&path, pass, None).unwrap();
        assert_eq!(preview.hosts.len(), 2);
        assert!(preview
            .hosts
            .iter()
            .any(|s| s.contains("ops@[2001:db8::8]:2222 · ↗ edge · SHA256:target")));
        assert!(b.list_hosts().unwrap().is_empty());
        assert!(b.import_connections(&path, pass, Some("stale")).is_err());
        assert!(b.list_hosts().unwrap().is_empty());
        b.import_connections(&path, pass, Some(&preview.token))
            .unwrap();
        let list = b.list_hosts().unwrap();
        let target = list.iter().find(|h| h.id == "h2").unwrap();
        assert_eq!(target.jump_host_id.as_deref(), Some("h1"));
        assert_eq!(target.port, 2222);
        assert_eq!(target.address, "2001:db8::8");
        assert_eq!(
            b.host_fingerprint("h2").unwrap().as_deref(),
            Some("SHA256:target")
        );
        let h = list.iter().find(|h| h.id == "h1").unwrap();
        assert!(h.startup_command.is_none());
        assert!(*b.host_secret(h).unwrap().1 == *a.host_secret(h).unwrap().1);
        assert_eq!(
            b.import_connections(&path, pass, None)
                .unwrap()
                .skipped
                .len(),
            2
        );
        let mut data = std::fs::read(&path).unwrap();
        assert!(!String::from_utf8_lossy(&data).contains("TEST-ONLY-SECRET"));
        data[40] ^= 1;
        std::fs::write(&path, data).unwrap();
        assert!(b.import_connections(&path, pass, None).is_err());
    }

    #[test]
    fn coexist_and_merge_while_stable_holds_lock() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stable.db");
        let beta = vault(&dir.path().join("beta.db"));
        assert!(beta.sync_stable(&path).unwrap().is_none());
        assert!(!path.exists());
        let stable = vault(&path);
        assert_eq!(beta.sync_stable(&path).unwrap().unwrap().added, 0);
        assert!(VaultLock::acquire(&path).is_err());
        stable.set_setting("theme", "light").unwrap();
        stable.upsert_host(&host("local", "local")).unwrap();
        let mut first = host("a", "first");
        first.auth = AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        };
        stable.upsert_host(&first).unwrap();
        stable.set_host_fingerprint("a", "first-pin").unwrap();
        stable.set_host_favorite("a", true).unwrap();
        let key = stable
            .create_identity(&IdentityReq::Generate {
                label: "key".into(),
                kind: KeyKind::Ed25519,
            })
            .unwrap();
        let mut second = host("b", "second");
        second.auth = AuthDraft::Key {
            identity_id: key.id.clone(),
        };
        second.jump_host_id = Some("a".into());
        stable.upsert_host(&second).unwrap();
        let sync = || beta.sync_stable(&path).unwrap().unwrap();
        assert_eq!(sync().added, 2);
        assert_eq!(sync().added, 0);
        assert_eq!(beta.list_hosts().unwrap().len(), 2);
        assert_eq!(beta.host_fingerprint("a").unwrap().unwrap(), "first-pin");
        assert!(beta.get_setting("theme").unwrap().is_none());
        assert!(beta
            .list_host_metadata()
            .unwrap()
            .iter()
            .any(|m| m.favorite));
        assert!(*beta.identity_pem(&key.id).unwrap() == *stable.identity_pem(&key.id).unwrap());
        let imported = beta
            .list_hosts()
            .unwrap()
            .into_iter()
            .find(|h| h.id == "a")
            .unwrap();
        assert!(
            *beta.host_secret(&imported).unwrap().1 == *stable.host_secret(&imported).unwrap().1
        );
        second.name = "new".into();
        stable.upsert_host(&second).unwrap();
        assert_eq!(sync().updated, 1);
        second.name = "my edit".into();
        beta.upsert_host(&second).unwrap();
        second.name = "upstream edit".into();
        stable.upsert_host(&second).unwrap();
        assert_eq!(sync().conflicts, 1);
        assert!(beta
            .list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.name == "my edit"));
        beta.delete_host("b").unwrap();
        assert_eq!(sync().added, 0);
        assert_eq!(beta.list_hosts().unwrap().len(), 1);
        stable.set_host_fingerprint("a", "other-pin").unwrap();
        assert_eq!(sync().conflicts, 2);
        assert_eq!(beta.host_fingerprint("a").unwrap().unwrap(), "first-pin");
        stable.delete_host("a").unwrap();
        sync();
        assert_eq!(beta.list_hosts().unwrap().len(), 1);
        assert!(stable
            .list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.id == "b" && h.name == "upstream edit"));
    }

    #[test]
    fn password_rotation_is_atomic_and_blocked_by_local_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stable.db");
        let stable = vault(&path);
        let beta = vault(&dir.path().join("beta.db"));
        let mut draft = host("a", "first");
        let rotate = |draft: &mut HostDraft| {
            let next = uuid::Uuid::new_v4().to_string();
            draft.auth = AuthDraft::Password {
                password: next.clone(),
            };
            stable.upsert_host(draft).unwrap();
            next
        };
        rotate(&mut draft);
        beta.sync_stable(&path).unwrap();
        let next = rotate(&mut draft);
        assert_eq!(beta.sync_stable(&path).unwrap().unwrap().updated, 1);
        let read = || beta.host_secret(&beta.list_hosts().unwrap()[0]).unwrap().1;
        assert!(*read() == next);
        let mut local = host("a", "edited");
        local.auth = AuthDraft::None;
        beta.upsert_host(&local).unwrap();
        rotate(&mut draft);
        assert_eq!(beta.sync_stable(&path).unwrap().unwrap().conflicts, 1);
        assert!(*read() == next);
        assert_eq!(beta.list_identities().unwrap().len(), 2);
    }

    #[test]
    fn isolate_bad_password_retry_and_preserve_local_repair() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stable.db");
        let stable = vault(&path);
        let beta = vault(&dir.path().join("beta.db"));
        let mut draft = host("old", "old");
        draft.auth = AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        };
        stable.upsert_host(&draft).unwrap();
        let original: String = stable
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT secret_blob FROM identities", [], |r| r.get(0))
            .unwrap();
        let replace = |blob: &str| {
            stable.conn.lock().unwrap().execute(
                "UPDATE identities SET secret_blob=?1 WHERE id=(SELECT identity_id FROM hosts WHERE id='old')",
                [blob]).unwrap();
        };
        replace("bad");
        assert!(beta.sync_stable(&path).is_err());
        assert!(beta.list_hosts().unwrap().is_empty());
        let mut jump = host("jump", "jump");
        jump.auth = AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        };
        stable.upsert_host(&jump).unwrap();
        stable
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE hosts SET jump_host_id='jump' WHERE id='old'", [])
            .unwrap();
        let sync = || beta.sync_stable(&path).unwrap().unwrap();
        let first = sync();
        assert_eq!(
            (first.added, first.needs_password, first.conflicts),
            (2, 1, 0)
        );
        let old = || {
            beta.list_hosts()
                .unwrap()
                .into_iter()
                .find(|h| h.id == "old")
                .unwrap()
        };
        assert!(old().identity_id.is_none());
        assert_eq!(old().jump_host_id.as_deref(), Some("jump"));
        assert_eq!(sync().updated, 0);
        replace(&original);
        assert_eq!(sync().updated, 1);
        assert_eq!(sync().needs_password, 0);
        assert!(beta.host_secret(&old()).is_ok());
        let mut broken = host("lost", "lost");
        broken.auth = AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        };
        stable.upsert_host(&broken).unwrap();
        stable.conn.lock().unwrap().execute("UPDATE identities SET secret_blob='bad' WHERE id=(SELECT identity_id FROM hosts WHERE id='lost')", []).unwrap();
        assert_eq!(sync().needs_password, 1);
        beta.upsert_host(&broken).unwrap();
        let saved = beta
            .list_hosts()
            .unwrap()
            .into_iter()
            .find(|h| h.id == "lost")
            .unwrap();
        stable.upsert_host(&broken).unwrap();
        assert_eq!(sync().needs_password, 0);
        assert!(beta
            .list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.id == "lost" && h.identity_id == saved.identity_id));
    }

    #[test]
    fn bad_credential_and_future_schema_leave_beta_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("stable.db");
        let stable = vault(&path);
        let beta = vault(&dir.path().join("beta.db"));
        stable.upsert_host(&host("h", "new")).unwrap();
        beta.upsert_host(&host("mine", "mine")).unwrap();
        stable.conn.lock().unwrap().execute("INSERT INTO identities(id,label,kind,secret_blob) VALUES ('bad','bad','rsa','bad')",[]).unwrap();
        assert!(beta.sync_stable(&path).is_err());
        assert_eq!(beta.list_hosts().unwrap().len(), 1);
        stable
            .conn
            .lock()
            .unwrap()
            .execute_batch("DELETE FROM identities; PRAGMA user_version=999")
            .unwrap();
        assert!(beta.sync_stable(&path).is_err());
        assert_eq!(beta.list_hosts().unwrap()[0].id, "mine");
    }

    #[test]
    fn backup_preview_distinguishes_name_endpoint_and_missing_jump() {
        use portable::SkipReason;
        let dir = tempfile::tempdir().unwrap();
        let source = vault(&dir.path().join("source.db"));
        let dest = vault(&dir.path().join("dest.db"));
        let path = dir.path().join("backup.tssh");
        let pass = uuid::Uuid::new_v4().to_string();
        dest.upsert_host(&host("local-copy", "gateway")).unwrap();
        let mut gateway = host("g", "gateway");
        gateway.port = Some(2202);
        source.upsert_host(&gateway).unwrap();
        source.upsert_host(&host("dup", "alias")).unwrap();
        let mut target = host("app", "internal");
        target.jump_host_id = Some("g".into());
        target.address = "192.0.2.17".into();
        source.upsert_host(&target).unwrap();
        source.export_connections(&path, &pass).unwrap();
        let plan = dest.import_connections(&path, &pass, None).unwrap();
        assert!(plan.hosts.is_empty());
        assert_eq!(plan.skipped.len(), 3);
        assert!(plan
            .skipped
            .iter()
            .any(|s| s.host.contains(":2202") && matches!(s.reason, SkipReason::Name)));
        assert!(plan
            .skipped
            .iter()
            .any(|s| s.host.contains("alias") && matches!(s.reason, SkipReason::Endpoint)));
        assert!(plan
            .skipped
            .iter()
            .any(|s| s.host.contains("↗ gateway") && matches!(s.reason, SkipReason::Jump)));
        assert_eq!(dest.list_hosts().unwrap().len(), 1);
    }
}
