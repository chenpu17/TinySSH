//! 正式版从同一用户的独立 Beta 库收回连接。预览不写库，确认时从头核对两端。
use super::*;
use serde_json::Value;
use std::collections::BTreeMap;

type Row = Vec<Value>;
type Rows = BTreeMap<String, Row>;

#[derive(serde::Serialize)]
pub struct Preview {
    pub items: Vec<Item>,
    pub token: String,
    pub backup: Option<PathBuf>,
    #[serde(skip)]
    pub changed_hosts: Vec<String>,
}

#[derive(serde::Serialize)]
pub struct Item {
    pub id: String,
    pub label: String,
    pub current: Option<String>,
    pub action: &'static str,
    pub conflict: bool,
    pub blocked: bool,
    pub requires: Vec<String>,
    // 内部口令仅随使用它的主机导入。复用时任选一台，普通密钥可独立导入。
    pub password_for: Vec<String>,
    pub credential_changed: bool,
}

#[derive(serde::Serialize)]
struct Snapshot {
    hosts: Rows,
    keys: Rows,
    favorites: BTreeMap<String, bool>,
}

fn load(db: &Connection, table: &str, cols: &str) -> Result<Rows> {
    let mut q = db
        .prepare(&format!(
            "SELECT json_array({cols},deleted_at) FROM {table} WHERE id!='local'"
        ))
        .map_err(db_err)?;
    let mut out = Rows::new();
    for raw in q.query_map([], |r| r.get::<_, String>(0)).map_err(db_err)? {
        let row: Row = serde_json::from_str(&raw.map_err(db_err)?).map_err(|_| conflict())?;
        let id = field(&row, 0)?;
        if id.is_empty() || id.chars().any(char::is_control) {
            return Err(conflict());
        }
        out.insert(id.into(), row);
    }
    Ok(out)
}

impl Snapshot {
    fn read(db: &Connection) -> Result<Self> {
        let version: u32 = db
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(db_err)?;
        if !(9..=SCHEMA_VERSION).contains(&version) {
            return Err(conflict());
        }
        let mut q = db
            .prepare("SELECT host_id,favorite FROM host_metadata")
            .map_err(db_err)?;
        let favorites = q
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(db_err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db_err)?;
        Ok(Self {
            hosts: load(db, "hosts", HOST)?,
            keys: load(db, "identities", IDENTITY)?,
            favorites,
        })
    }
}

fn deleted(row: &Row) -> bool {
    !row.last().is_some_and(Value::is_null)
}

fn label(row: &Row, hosts: &Rows, keys: &Rows) -> Result<String> {
    let jump = row[8]
        .as_str()
        .and_then(|j| hosts.get(j))
        .and_then(|r| r[1].as_str())
        .unwrap_or("—");
    let key = row[7]
        .as_str()
        .and_then(|k| keys.get(k))
        .and_then(|r| {
            r[4].as_str()
                .or_else(|| r[1].as_str().filter(|l| !l.starts_with("pwd:")))
        })
        .unwrap_or("—");
    let tags: Vec<String> = serde_json::from_str(field(row, 9)?).map_err(|_| conflict())?;
    let extra = if tags.is_empty() {
        String::new()
    } else {
        format!(" · #{}", tags.join(" #"))
    };
    Ok(format!(
        "{} · {}@{}:{} · {} {} · ↗ {} · {} · {} · Shell {}{}",
        field(row, 1)?,
        field(row, 5)?,
        field(row, 3)?,
        row[4],
        field(row, 6)?,
        key,
        jump,
        row[12].as_str().unwrap_or("—"),
        row[13].as_str().unwrap_or("UTF-8"),
        if row[14] == 1 { "✓" } else { "−" },
        extra
    ))
}

fn hash(data: &impl serde::Serialize) -> Result<String> {
    Ok(digest(
        &serde_json::to_string(data).map_err(|_| conflict())?,
    ))
}

// 两端密文随机数不同。仅在 vault 内比较明文，前端只收到标签和公钥指纹。
fn same_key(src: &Row, dst: &Row, from: &[u8; 32], to: &[u8; 32]) -> Result<bool> {
    Ok(!deleted(dst)
        && src[2..5] == dst[2..5]
        && decrypt(from, field(src, 0)?, field(src, 5)?)?
            == decrypt(to, field(dst, 0)?, field(dst, 5)?)?)
}

fn invalid(msg: &str) -> Error {
    Error::InvalidInput(msg.into())
}

fn backup(db: &Connection) -> Result<PathBuf> {
    let dir = Path::new(db.path().ok_or_else(conflict)?)
        .parent()
        .ok_or_else(conflict)?;
    let file = tempfile::Builder::new()
        .prefix("before-beta-")
        .suffix(".db")
        .tempfile_in(dir)
        .map_err(|e| Error::Io(e.to_string()))?;
    db.execute(
        "VACUUM INTO ?1",
        [file.path().to_str().ok_or_else(conflict)?],
    )
    .map_err(db_err)?;
    file.as_file()
        .sync_all()
        .map_err(|e| Error::Io(e.to_string()))?;
    Ok(file.keep().map_err(|e| Error::Io(e.to_string()))?.1)
}

impl Vault {
    pub fn reconcile_beta(
        &self,
        home: &Path,
        token: Option<&str>,
        selected: &[String],
    ) -> Result<Preview> {
        self.reconcile_with_key(home, token, selected, |db| self.source_key(db))
    }

    fn reconcile_with_key(
        &self,
        home: &Path,
        token: Option<&str>,
        selected: &[String],
        source_key: impl FnOnce(&Connection) -> Result<Zeroizing<[u8; 32]>>,
    ) -> Result<Preview> {
        let path = beta_db(home)?;
        if path.is_symlink() || path.parent().is_none_or(Path::is_symlink) || !path.is_file() {
            return Err(invalid("请检查 Beta 数据库路径"));
        }
        let _lock = VaultLock::acquire(&path)
            .map_err(|_| invalid("无法锁定 Beta 库，请退出 Beta 后重试"))?;
        let mut db =
            Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(db_err)?;
        db.pragma_update(None, "trusted_schema", false)
            .map_err(db_err)?;
        let src = db.transaction().map_err(db_err)?;
        let beta = Snapshot::read(&src)?;
        let key = source_key(&src)?;
        let mut stable = self.conn.lock().unwrap();
        let mut plan = self.plan(&src, &beta, &key, &Snapshot::read(&stable)?)?;
        let Some(expected) = token else {
            return Ok(plan);
        };
        let chosen: HashSet<_> = selected.iter().collect();
        if expected != plan.token {
            return Err(invalid("主机库已变化，请重新预览"));
        }
        let items: Vec<_> = plan
            .items
            .iter()
            .filter(|i| chosen.contains(&i.id))
            .collect();
        if chosen.is_empty()
            || items.len() != selected.len()
            || items.iter().any(|i| {
                i.blocked
                    || !i.requires.iter().all(|r| chosen.contains(r))
                    || (!i.password_for.is_empty()
                        && !i.password_for.iter().any(|r| chosen.contains(r)))
            })
        {
            return Err(invalid("请选择有效的变更及其依赖项"));
        }
        // 独占正式库连接期间先保存 WAL 一致快照。写事务内再核对一次，拒绝外部改动。
        plan.backup = Some(backup(&stable)?);
        let tx = stable
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(db_err)?;
        let local = Snapshot::read(&tx)?;
        if self.plan(&src, &beta, &key, &local)?.token != expected {
            return Err(invalid("主机库已变化，请重新预览"));
        }
        tx.execute_batch("PRAGMA defer_foreign_keys=ON")
            .map_err(db_err)?;
        for item in items {
            if let Some(id) = item.id.strip_prefix("key:") {
                let mut row = beta.keys[id].clone();
                if deleted(&row) {
                    tx.execute(
                        "UPDATE identities SET deleted_at=?1 WHERE id=?2",
                        params![row[8].as_i64(), id],
                    )
                    .map_err(db_err)?;
                } else {
                    portable::rewrap(&mut row, &key, &self.master)?;
                    write_row(
                        &tx,
                        "identities",
                        IDENTITY,
                        &serde_json::to_string(&row).map_err(|_| conflict())?,
                    )?;
                }
            } else {
                let id = item.id.strip_prefix("host:").ok_or_else(conflict)?;
                let mut row = beta.hosts[id].clone();
                if deleted(&row) {
                    tx.execute(
                        "UPDATE hosts SET deleted_at=?1 WHERE id=?2",
                        params![row[16].as_i64(), id],
                    )
                    .map_err(db_err)?;
                    tx.execute("DELETE FROM host_metadata WHERE host_id=?1", [id])
                        .map_err(db_err)?;
                } else {
                    // 不导入自动执行命令；已存主机保留正式版的命令。
                    row[15] = local.hosts.get(id).map_or(Value::Null, |h| h[15].clone());
                    write_row(
                        &tx,
                        "hosts",
                        HOST,
                        &serde_json::to_string(&row).map_err(|_| conflict())?,
                    )?;
                    if !local.hosts.contains_key(id) && beta.favorites.get(id) == Some(&true) {
                        tx.execute(
                            "INSERT INTO host_metadata(host_id,favorite) VALUES(?1,1)",
                            [id],
                        )
                        .map_err(db_err)?;
                    }
                }
                plan.changed_hosts.push(id.into());
            }
        }
        validate_links(&Snapshot::read(&tx)?)?;
        tx.commit().map_err(db_err)?;
        Ok(plan)
    }

    fn plan(
        &self,
        src: &Connection,
        beta: &Snapshot,
        key: &[u8; 32],
        local: &Snapshot,
    ) -> Result<Preview> {
        let mut base = BTreeMap::new();
        if src.table_exists(None, "beta_import").map_err(db_err)? {
            let mut q = src
                .prepare("SELECT kind,id,source_hash,local_hash FROM beta_import ORDER BY kind,id")
                .map_err(db_err)?;
            for entry in q
                .query_map([], |r| {
                    Ok((
                        format!("{}:{}", r.get::<_, String>(0)?, r.get::<_, String>(1)?),
                        (r.get::<_, String>(2)?, r.get::<_, String>(3)?),
                    ))
                })
                .map_err(db_err)?
            {
                let (id, pair) = entry.map_err(db_err)?;
                base.insert(id, pair);
            }
        }
        let token = hash(&(beta, local, &base))?;
        let mut items = Vec::new();
        let mut unusable = HashSet::new();
        if let Some(row) = local.keys.values().find(|k| !deleted(k)) {
            decrypt(&self.master, field(row, 0)?, field(row, 5)?)?;
        }
        let mut consumers: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for (id, host) in &beta.hosts {
            if !deleted(host) && host[6] == "password" {
                if let Some(key) = host[7].as_str() {
                    consumers.entry(key).or_default().push(id);
                }
            }
        }
        for (id, row) in &beta.keys {
            let current = local.keys.get(id);
            let remove = deleted(row);
            if remove && current.is_none_or(deleted) {
                continue;
            }
            let password = field(row, 2)? == "password";
            let internal = password && field(row, 1)?.starts_with("pwd:");
            let linked = consumers.get(id.as_str());
            if !remove && internal && linked.is_none() {
                continue;
            }
            let code = format!("key:{id}");
            let blocked = if let Some(old) = current {
                if !remove && same_key(row, old, key, &self.master)? {
                    continue;
                }
                // 已有密钥不能被同 ID 凭据替换；不复活本地墓碑。
                !remove
            } else {
                portable::rewrap(&mut row.clone(), key, &self.master)?;
                false
            };
            if blocked {
                unusable.insert(id.as_str());
            }
            let describe = |r: &Row| {
                format!(
                    "{} · {} · {}",
                    r[1].as_str().unwrap_or(""),
                    r[2].as_str().unwrap_or(""),
                    r[4].as_str().unwrap_or("—")
                )
            };
            let changed = if let Some(old) = current {
                let before = hash(old)?;
                base.get(&format!("identity:{id}"))
                    .is_none_or(|b| b.0 != before)
            } else {
                false
            };
            items.push(Item {
                id: code,
                label: if internal {
                    format!(
                        "Password · {}",
                        linked
                            .and_then(|ids| ids.first())
                            .and_then(|id| beta.hosts[*id][1].as_str())
                            .unwrap_or("—")
                    )
                } else {
                    describe(row)
                },
                current: current.map(describe),
                action: if remove { "delete" } else { "add" },
                conflict: blocked || changed,
                blocked,
                requires: vec![],
                password_for: if internal && !remove {
                    linked
                        .into_iter()
                        .flatten()
                        .map(|id| format!("host:{id}"))
                        .collect()
                } else {
                    vec![]
                },
                credential_changed: false,
            });
        }
        for (id, row) in &beta.hosts {
            let current = local.hosts.get(id);
            let code = format!("host:{id}");
            let remove = deleted(row);
            let mut blocked = false;
            let ambiguous;
            let mut requires = Vec::new();
            if let Some(old) = current {
                if deleted(old) {
                    continue;
                }
                // 时间戳和自动执行命令不单独触发回迁。
                if !remove && row[..10] == old[..10] && row[12..15] == old[12..15] {
                    continue;
                }
                if let Some((stable_hash, beta_hash)) = base.get(&code) {
                    if hash(row)? == *beta_hash {
                        continue;
                    }
                    ambiguous = hash(old)? != *stable_hash;
                } else {
                    ambiguous = true;
                }
                blocked = !remove
                    && ((!old[12].is_null() && old[12] != row[12])
                        || (old[6] == "password"
                            && !old[7].is_null()
                            && row[6] == "password"
                            && row[7].is_null()));
                // 防止把正式版的启动命令和信任关系带到不同端点。
                blocked |=
                    !remove && row[3..6] != old[3..6] && (!old[12].is_null() || !old[15].is_null());
            } else if remove {
                continue;
            } else {
                ambiguous = local
                    .hosts
                    .values()
                    .any(|h| !deleted(h) && (row[1] == h[1] || row[3..6] == h[3..6]));
            }
            if !remove {
                for idx in [1, 3, 5] {
                    let s = field(row, idx)?;
                    if s.trim().is_empty() || s.chars().any(char::is_control) {
                        blocked = true;
                    }
                }
                if !row[4].as_u64().is_some_and(|n| (1..=65535).contains(&n)) {
                    blocked = true;
                }
                if let Some(iid) = row[7].as_str() {
                    blocked |= unusable.contains(iid) || beta.keys.get(iid).is_none_or(deleted);
                    if !local.keys.contains_key(iid) {
                        requires.push(format!("key:{iid}"));
                    }
                }
                // 中间跳板的直接配置未变时，上游端点和信任关系仍可能已变。
                let mut hop = row;
                for _ in 0..3 {
                    let Some(j) = hop[8].as_str() else { break };
                    let Some(jump) = beta.hosts.get(j).filter(|r| !deleted(r)) else {
                        blocked = true;
                        break;
                    };
                    if local
                        .hosts
                        .get(j)
                        .is_none_or(|h| deleted(h) || h[3..9] != jump[3..9] || h[12] != jump[12])
                    {
                        requires.push(format!("host:{j}"));
                    }
                    hop = jump;
                }
                blocked |= !hop[8].is_null();
            }
            items.push(Item {
                id: code,
                label: label(row, &beta.hosts, &beta.keys)?,
                current: current
                    .map(|r| label(r, &local.hosts, &local.keys))
                    .transpose()?,
                action: if remove {
                    "delete"
                } else if current.is_some() {
                    "update"
                } else {
                    "add"
                },
                conflict: ambiguous || blocked,
                blocked,
                requires,
                password_for: vec![],
                credential_changed: !remove && current.is_some_and(|old| old[6..8] != row[6..8]),
            });
        }
        loop {
            let available: HashSet<_> = items
                .iter()
                .filter(|i| !i.blocked)
                .map(|i| i.id.clone())
                .collect();
            let mut changed = false;
            for item in items.iter_mut().filter(|i| !i.blocked) {
                if item.requires.iter().any(|r| !available.contains(r))
                    || (!item.password_for.is_empty()
                        && !item.password_for.iter().any(|r| available.contains(r)))
                {
                    item.blocked = true;
                    changed = true;
                }
            }
            if !changed {
                break;
            }
        }
        Ok(Preview {
            token,
            items,
            backup: None,
            changed_hosts: vec![],
        })
    }
}

// 在最终图上校验，允许同一批次修改跳板、解绑凭据或删除依赖项。
fn validate_links(s: &Snapshot) -> Result<()> {
    for row in s.hosts.values().filter(|r| !deleted(r)) {
        let kind = if row[7].is_null() {
            None
        } else {
            let key = s
                .keys
                .get(field(row, 7)?)
                .filter(|k| !deleted(k))
                .ok_or_else(|| invalid("缺少凭据或仍有主机使用待删除的凭据"))?;
            Some(field(key, 2)?)
        };
        match (field(row, 6)?, kind) {
            ("agent" | "keyboard-interactive", None)
            | ("password", Some("password") | None)
            | ("key", Some("ed25519" | "rsa" | "ecdsa")) => {}
            _ => return Err(conflict()),
        }
        let mut cur = row;
        for _ in 0..3 {
            if cur[8].is_null() {
                break;
            }
            cur = s
                .hosts
                .get(field(cur, 8)?)
                .filter(|h| !deleted(h))
                .ok_or_else(|| invalid("缺少跳板或仍有主机使用待删除的跳板"))?;
        }
        if !cur[8].is_null() {
            return Err(invalid("跳板链成环或超过三层"));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::tests::{host, vault};
    use super::*;
    fn pair() -> (tempfile::TempDir, Vault, Vault) {
        let tmp = tempfile::tempdir().unwrap();
        for dir in [".tinyssh", ".tinyssh-beta"] {
            std::fs::create_dir(tmp.path().join(dir)).unwrap();
        }
        let a = vault(&tmp.path().join(".tinyssh/tinyssh.db"));
        let b = vault(&beta_db(tmp.path()).unwrap());
        (tmp, a, b)
    }

    #[test]
    fn preview_lock_dependencies_secret_backup_and_restore() {
        let (dir, a, b) = pair();
        let home = dir.path();
        let path = home.join(".tinyssh/tinyssh.db");
        let mut jump = host("j", "jump");
        let pass = uuid::Uuid::new_v4().to_string();
        jump.auth = AuthDraft::Password {
            password: pass.clone(),
        };
        jump.startup_command = Some("echo ignored".into());
        b.upsert_host(&jump).unwrap();
        let mut target = host("t", "target");
        target.jump_host_id = Some("j".into());
        b.upsert_host(&target).unwrap();
        b.set_host_fingerprint("t", "pin").unwrap();
        b.set_host_favorite("t", true).unwrap();
        assert!(a.reconcile_beta(home, None, &[]).is_err());
        drop(b);
        let preview = a.reconcile_beta(home, None, &[]).unwrap();
        assert_eq!(preview.items.len(), 3);
        let public = serde_json::to_string(&preview).unwrap();
        assert!(!public.contains(&pass) && !public.contains("echo ignored"));
        let apply = |sel: &[String]| a.reconcile_beta(home, Some(&preview.token), sel);
        assert!(apply(&["host:t".into()]).is_err());
        assert!(a.list_hosts().unwrap().is_empty());
        let all = preview
            .items
            .iter()
            .map(|i| i.id.clone())
            .collect::<Vec<_>>();
        let done = apply(&all).unwrap();
        assert!(apply(&all).is_err());
        let j = a
            .list_hosts()
            .unwrap()
            .into_iter()
            .find(|h| h.id == "j")
            .unwrap();
        assert!(j.startup_command.is_none());
        assert_eq!(*a.host_secret(&j).unwrap().1, pass);
        assert_eq!(a.host_fingerprint("t").unwrap().as_deref(), Some("pin"));
        assert!(a.list_host_metadata().unwrap()[0].favorite);
        assert!(a.reconcile_beta(home, None, &[]).unwrap().items.is_empty());
        let beta = vault(&beta_db(home).unwrap());
        let ciphertext = |v: &Vault| {
            v.conn
                .lock()
                .unwrap()
                .query_row("SELECT secret_blob FROM identities", [], |r| {
                    r.get::<_, String>(0)
                })
                .unwrap()
        };
        assert_ne!(ciphertext(&a), ciphertext(&beta));
        drop(a);
        restore_from(&path, &done.backup.unwrap()).unwrap();
        assert!(vault(&path).list_hosts().unwrap().is_empty());
    }

    #[test]
    fn baseline_conflicts_pins_deletions_and_stale_previews() {
        let (dir, a, b) = pair();
        let home = dir.path();
        for id in ["stable", "both", "beta", "gone", "pinned", "removed"] {
            a.upsert_host(&host(id, id)).unwrap();
        }
        a.set_host_fingerprint("pinned", "original").unwrap();
        b.sync_stable(&home.join(".tinyssh/tinyssh.db")).unwrap();
        for id in ["stable", "both"] {
            a.upsert_host(&host(id, "stable edit")).unwrap();
        }
        for id in ["both", "beta", "removed"] {
            b.upsert_host(&host(id, "beta edit")).unwrap();
        }
        b.delete_host("gone").unwrap();
        a.delete_host("removed").unwrap();
        b.set_host_fingerprint("pinned", "replacement").unwrap();
        drop(b);
        let preview = || a.reconcile_beta(home, None, &[]).unwrap();
        let p = preview();
        let item = |id: &str| p.items.iter().find(|i| i.id == id).unwrap();
        assert_eq!(p.items.len(), 4);
        assert!(item("host:both").conflict);
        assert!(!item("host:beta").conflict);
        assert!(item("host:pinned").blocked);
        assert_eq!(item("host:gone").action, "delete");
        let apply = |p: &Preview, id: &str| a.reconcile_beta(home, Some(&p.token), &[id.into()]);
        assert!(apply(&p, "host:pinned").is_err());
        a.upsert_host(&host("another", "other")).unwrap();
        assert!(apply(&p, "host:gone").is_err());
        let p = preview();
        vault(&beta_db(home).unwrap())
            .upsert_host(&host("new", "new"))
            .unwrap();
        assert!(apply(&p, "host:gone").is_err());
        apply(&preview(), "host:gone").unwrap();
        apply(&preview(), "host:both").unwrap();
        assert_eq!(
            a.host_fingerprint("pinned").unwrap().as_deref(),
            Some("original")
        );
        let hosts = a.list_hosts().unwrap();
        assert!(!hosts
            .iter()
            .any(|h| matches!(h.id.as_str(), "gone" | "removed")));
        assert!(hosts
            .iter()
            .any(|h| h.id == "both" && h.name == "beta edit"));
    }

    #[test]
    fn independent_master_keys_and_corrupt_source() {
        let (dir, a, mut b) = pair();
        b.master = Zeroizing::new([27; 32]);
        let key = b
            .create_identity(&IdentityReq::Generate {
                label: "dev".into(),
                kind: KeyKind::Ed25519,
            })
            .unwrap();
        let pem = b.identity_pem(&key.id).unwrap();
        drop(b);
        let home = dir.path();
        assert!(a.reconcile_beta(home, None, &[]).is_err());
        let apply = |token: Option<&str>, selection: &[String]| {
            a.reconcile_with_key(home, token, selection, |_| Ok(Zeroizing::new([27; 32])))
        };
        let preview = apply(None, &[]).unwrap();
        apply(Some(&preview.token), &[preview.items[0].id.clone()]).unwrap();
        assert!(*a.identity_pem(&key.id).unwrap() == *pem);
        assert!(apply(None, &[]).unwrap().items.is_empty());
        vault(&beta_db(home).unwrap())
            .conn
            .lock()
            .unwrap()
            .execute("UPDATE identities SET secret_blob='broken'", [])
            .unwrap();
        assert!(apply(None, &[]).is_err());
        assert!(*a.identity_pem(&key.id).unwrap() == *pem);
    }

    #[test]
    fn missing_baseline_and_failed_batch_leave_stable_intact() {
        let (dir, a, b) = pair();
        let home = dir.path();
        a.upsert_host(&host("a", "stable")).unwrap();
        b.upsert_host(&host("a", "beta")).unwrap();
        for (id, jump) in [("x", "y"), ("y", "x")] {
            b.upsert_host(&host(id, id)).unwrap();
            b.conn
                .lock()
                .unwrap()
                .execute_batch("PRAGMA foreign_keys=OFF")
                .unwrap();
            b.conn
                .lock()
                .unwrap()
                .execute("UPDATE hosts SET jump_host_id=?1 WHERE id=?2", [jump, id])
                .unwrap();
        }
        drop(b);
        let p = a.reconcile_beta(home, None, &[]).unwrap();
        assert!(p.items[0].conflict);
        assert!(p
            .items
            .iter()
            .filter(|i| i.id != "host:a")
            .all(|i| i.blocked));
        let all = p.items.iter().map(|i| i.id.clone()).collect::<Vec<_>>();
        assert!(a.reconcile_beta(home, Some(&p.token), &all).is_err());
        let hosts = a.list_hosts().unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].name, "stable");
    }

    #[test]
    fn rotated_password_requires_the_host_and_preserves_backup() {
        let (dir, stable, beta) = pair();
        let home = dir.path();
        let db = home.join(".tinyssh/tinyssh.db");
        let mut draft = host("app", "build");
        let before = uuid::Uuid::new_v4().to_string();
        let after = uuid::Uuid::new_v4().to_string();
        draft.auth = AuthDraft::Password {
            password: before.clone(),
        };
        stable.upsert_host(&draft).unwrap();
        beta.sync_stable(&db).unwrap();
        draft.auth = AuthDraft::Password {
            password: after.clone(),
        };
        beta.upsert_host(&draft).unwrap();
        drop(beta);
        let preview = stable.reconcile_beta(home, None, &[]).unwrap();
        let json = serde_json::to_string(&preview).unwrap();
        assert!(!json.contains(&before) && !json.contains(&after));
        let password_item = preview
            .items
            .iter()
            .find(|i| i.id.starts_with("key:"))
            .unwrap();
        assert_eq!(password_item.password_for, ["host:app"]);
        assert!(preview
            .items
            .iter()
            .any(|i| i.id == "host:app" && i.credential_changed));
        let key = password_item.id.clone();
        let apply = |ids: &[String]| stable.reconcile_beta(home, Some(&preview.token), ids);
        assert!(
            apply(std::slice::from_ref(&key)).is_err(),
            "detached password import"
        );
        assert!(apply(&["host:app".into()]).is_err());
        let check = |v: &Vault, expected: &str| {
            let hosts = v.list_hosts().unwrap();
            assert_eq!(hosts.len(), 1);
            assert!(v.host_secret(&hosts[0]).unwrap().1.as_str() == expected);
        };
        check(&stable, &before);
        let result = apply(&[key, "host:app".into()]).unwrap();
        check(&stable, &after);
        assert!(stable
            .reconcile_beta(home, None, &[])
            .unwrap()
            .items
            .is_empty());
        check(&vault(&result.backup.unwrap()), &before);
    }

    #[test]
    fn new_host_must_confirm_changes_beyond_first_jump() {
        let (dir, stable, beta) = pair();
        let home = dir.path();
        let mut edge = host("edge", "edge");
        stable.upsert_host(&edge).unwrap();
        let mut inner = host("inner", "inner");
        inner.jump_host_id = Some("edge".into());
        stable.upsert_host(&inner).unwrap();
        beta.sync_stable(&home.join(".tinyssh/tinyssh.db")).unwrap();
        edge.port = Some(2222);
        stable.upsert_host(&edge).unwrap();
        edge.port = Some(2223);
        beta.upsert_host(&edge).unwrap();
        let mut app = host("app", "app");
        app.jump_host_id = Some("inner".into());
        beta.upsert_host(&app).unwrap();
        drop(beta);
        let p = stable.reconcile_beta(home, None, &[]).unwrap();
        let target = p.items.iter().find(|i| i.id == "host:app").unwrap();
        assert_eq!(target.requires, ["host:edge"]);
        assert!(p.items.iter().any(|i| i.id == "host:edge" && i.conflict));
        let apply = |ids: &[String]| stable.reconcile_beta(home, Some(&p.token), ids);
        assert!(apply(&["host:app".into()]).is_err());
        apply(&["host:app".into(), "host:edge".into()]).unwrap();
        assert!(stable
            .list_hosts()
            .unwrap()
            .iter()
            .any(|h| h.id == "edge" && h.port == 2223));
        assert!(stable
            .reconcile_beta(home, None, &[])
            .unwrap()
            .items
            .is_empty());
    }

    #[test]
    fn failed_jump_deletion_rolls_back_the_entire_batch() {
        let (dir, stable, beta) = pair();
        let home = dir.path();
        stable.upsert_host(&host("jump", "gateway")).unwrap();
        beta.sync_stable(&home.join(".tinyssh/tinyssh.db")).unwrap();
        // 同步之后，正式版增加了依赖，Beta 侧看不到这台机器。
        let mut target = host("internal", "internal");
        target.jump_host_id = Some("jump".into());
        stable.upsert_host(&target).unwrap();
        beta.delete_host("jump").unwrap();
        beta.upsert_host(&host("app", "app")).unwrap();
        drop(beta);
        let preview = stable.reconcile_beta(home, None, &[]).unwrap();
        assert_eq!(preview.items.len(), 2);
        assert!(preview.items.iter().all(|i| !i.blocked));
        let apply = |ids: &[String]| stable.reconcile_beta(home, Some(&preview.token), ids);
        let error = apply(&["host:app".into(), "host:jump".into()])
            .err()
            .unwrap();
        assert!(error.to_string().contains("使用待删除的跳板"));
        // 新增和删除都已在事务内执行，失败后仍可按原预览只导入新增项。
        assert_eq!(
            stable.reconcile_beta(home, None, &[]).unwrap().token,
            preview.token
        );
        apply(&["host:app".into()]).unwrap();
        assert_eq!(stable.list_hosts().unwrap().len(), 3);
    }

    #[test]
    fn blocked_host_cannot_leave_an_importable_password() {
        let (dir, stable, beta) = pair();
        let home = dir.path();
        let mut app = host("app", "app");
        stable.upsert_host(&app).unwrap();
        stable.set_host_fingerprint("app", "original").unwrap();
        beta.sync_stable(&home.join(".tinyssh/tinyssh.db")).unwrap();
        app.auth = AuthDraft::Password {
            password: uuid::Uuid::new_v4().to_string(),
        };
        beta.upsert_host(&app).unwrap();
        beta.set_host_fingerprint("app", "different").unwrap();
        drop(beta);
        let p = stable.reconcile_beta(home, None, &[]).unwrap();
        assert_eq!(p.items.len(), 2);
        assert!(p.items.iter().all(|i| i.blocked));
        let ids = p.items.iter().map(|i| i.id.clone()).collect::<Vec<_>>();
        assert!(stable.reconcile_beta(home, Some(&p.token), &ids).is_err());
        assert!(Snapshot::read(&stable.conn.lock().unwrap())
            .unwrap()
            .keys
            .is_empty());
    }
}
