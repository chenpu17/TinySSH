//! 只迁移连接配置和凭据。归档不包含设备主密钥、会话、设置、启动命令或转发授权。
use super::*;
use rand::RngCore;
use serde_json::Value;
use std::io::{Read, Write};
const MAGIC: &[u8; 8] = b"TSSHBA01";
const MAX: usize = 32 * 1024 * 1024;
type Row = Vec<Value>;
#[derive(serde::Serialize, serde::Deserialize)]
struct Archive {
    hosts: Vec<Row>,
    keys: Vec<Row>,
}
#[derive(Default, serde::Serialize)]
pub struct Preview {
    pub hosts: Vec<String>,
    pub skipped: Vec<SkippedHost>,
    pub keys: usize,
    pub credentials: Vec<String>,
    pub token: String,
}

#[derive(serde::Serialize)]
pub struct SkippedHost {
    pub host: String,
    pub reason: SkipReason,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    HostId,
    Credential,
    MissingKey,
    Name,
    Endpoint,
    Jump,
}

fn save_new(path: &Path, data: &[u8]) -> Result<()> {
    if data.len() > MAX {
        return Err(conflict());
    }
    let err = |e: std::io::Error| Error::Io(e.to_string());
    let mut f =
        tempfile::NamedTempFile::new_in(path.parent().ok_or_else(conflict)?).map_err(err)?;
    f.write_all(data).map_err(err)?;
    f.as_file().sync_all().map_err(err)?;
    f.persist_noclobber(path).map_err(|e| err(e.error))?;
    Ok(())
}
fn rows(db: &Connection, table: &str, cols: &str) -> Result<Vec<Row>> {
    let mut q=db.prepare(&format!("SELECT json_array({cols}) FROM {table} WHERE deleted_at IS NULL AND id!='local' ORDER BY id")).map_err(db_err)?;
    let mut out = vec![];
    for r in q.query_map([], |r| r.get::<_, String>(0)).map_err(db_err)? {
        out.push(serde_json::from_str(&r.map_err(db_err)?).map_err(|_| conflict())?);
    }
    Ok(out)
}
pub(super) fn rewrap(row: &mut Row, from: &[u8; 32], to: &[u8; 32]) -> Result<()> {
    let bytes = decrypt(from, field(row, 0)?, field(row, 5)?)?;
    // 旧版导入的 RSA/ECDSA 有可能被标成 ed25519。仅修正归档或待导入副本。
    if field(row, 2)? != "password" {
        use russh::keys::PublicKeyBase64;
        let key = russh::keys::decode_secret_key(
            std::str::from_utf8(&bytes).map_err(|_| conflict())?,
            None,
        )
        .map_err(|_| conflict())?;
        let public = key.public_key();
        if field(row, 3)? != public.public_key_base64()
            || field(row, 4)?
                != public
                    .fingerprint(russh::keys::ssh_key::HashAlg::Sha256)
                    .to_string()
        {
            return Err(conflict());
        }
        row[2] = identity_kind_name(&identity_kind(key.algorithm())?).into();
    }
    row[5] = base64::engine::general_purpose::STANDARD
        .encode(seal_identity(to, field(row, 0)?, &bytes))
        .into();
    Ok(())
}

impl Vault {
    pub fn export_connections(&self, path: &Path, pass: &str) -> Result<()> {
        if pass.trim().chars().count() < 12 {
            return Err(Error::InvalidInput("备份口令至少 12 个字符".into()));
        }
        let mut salt = [0u8; 16];
        rand::rng().fill_bytes(&mut salt);
        let key = argon2_derive_with_salt(pass, &salt);
        let mut archive = {
            let db = self.conn.lock().unwrap();
            Archive {
                hosts: rows(&db, "hosts", HOST)?,
                keys: rows(&db, "identities", IDENTITY)?,
            }
        };
        for row in &mut archive.hosts {
            row[15] = Value::Null;
        }
        for row in &mut archive.keys {
            rewrap(row, &self.master, &key)?;
        }
        let buf = Zeroizing::new(serde_json::to_vec(&archive).map_err(|_| conflict())?);
        let mut out = MAGIC.to_vec();
        out.extend(salt);
        out.extend(seal(&key, &buf));
        save_new(path, &out)
    }
    // 预览和确认走相同事务。只有用户确认的文件与计划仍匹配才提交。
    pub fn import_connections(
        &self,
        path: &Path,
        pass: &str,
        confirm: Option<&str>,
    ) -> Result<Preview> {
        let mut buf = vec![];
        let f = std::fs::File::open(path).map_err(|e| Error::Io(e.to_string()))?;
        if !f.metadata().is_ok_and(|m| m.is_file()) {
            return Err(conflict());
        }
        f.take((MAX + 1) as u64)
            .read_to_end(&mut buf)
            .map_err(|e| Error::Io(e.to_string()))?;
        if buf.len() > MAX || buf.len() < 64 || !buf.starts_with(MAGIC) {
            return Err(Error::InvalidInput("备份格式无效".into()));
        }
        let key = argon2_derive_with_salt(pass, &buf[8..24]);
        let plain = open_seal(&key, &buf[24..])
            .map_err(|_| Error::InvalidInput("口令错误或文件已损坏".into()))?;
        let mut archive: Archive = serde_json::from_slice(&plain).map_err(|_| conflict())?;
        let mut db = self.conn.lock().unwrap();
        let tx = db.transaction().map_err(db_err)?;
        // 与现有库密钥不一致时禁止继续，防止同一库混用设备密钥。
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
        let mut plan = Preview::default();
        let mut available = std::collections::BTreeMap::new();
        let mut unique = HashSet::new();
        let mut hash = Sha256::new();
        hash.update(&buf);
        for row in &mut archive.keys {
            let id = field(row, 0)?.to_owned();
            if row.len() != 8 || !unique.insert(id.clone()) || id == "local" {
                return Err(conflict());
            }
            if read_row(&tx, "identities", IDENTITY, &id)?.is_some() {
                continue;
            }
            rewrap(row, &key, &self.master)?;
            write_row(
                &tx,
                "identities",
                IDENTITY,
                &serde_json::to_string(row).map_err(|_| conflict())?,
            )?;
            let kind = field(row, 2)?;
            if !matches!(kind, "password" | "rsa" | "ed25519" | "ecdsa") {
                return Err(conflict());
            }
            let summary = if kind == "password" {
                "Password".to_owned()
            } else {
                format!("{} · {} · {}", field(row, 1)?, kind, field(row, 4)?)
            };
            available.insert(id, (kind.to_owned(), summary));
        }
        let mut ids = HashSet::new();
        let mut ready = HashSet::new();
        let mut pending = vec![];
        let names = archive
            .hosts
            .iter()
            .map(|row| Ok((field(row, 0)?.to_owned(), field(row, 1)?.to_owned())))
            .collect::<Result<HashMap<_, _>>>()?;
        for mut row in archive.hosts {
            let id = field(&row, 0)?.to_owned();
            if row.len() != 16 || id == "local" || !ids.insert(id.clone()) {
                return Err(conflict());
            }
            let name = field(&row, 1)?.to_owned();
            let address = field(&row, 3)?;
            let user = field(&row, 5)?;
            let port = row[4]
                .as_u64()
                .filter(|p| (1..=65535).contains(p))
                .ok_or_else(conflict)?;
            if [name.as_str(), address, user]
                .iter()
                .any(|v| v.is_empty() || v.chars().any(char::is_control))
            {
                return Err(conflict());
            }
            let address = if address.parse::<std::net::Ipv6Addr>().is_ok() {
                format!("[{address}]")
            } else {
                address.to_owned()
            };
            let mut label = format!("{name} · {user}@{address}:{port}");
            if let Some(jump) = row[8].as_str().and_then(|id| names.get(id)) {
                label.push_str(&format!(" · ↗ {jump}"));
            }
            if let Some(pin) = row[12].as_str() {
                label.push_str(&format!(" · {pin}"));
            }
            // 任何同 ID（含墓碑）、同名、同端点或已有凭据冲突均跳过，不借用本机凭据。
            if read_row(&tx, "hosts", HOST, &id)?.is_some() {
                plan.skipped.push(SkippedHost {
                    host: label,
                    reason: SkipReason::HostId,
                });
                continue;
            }
            if !row[7].is_null() && !available.contains_key(field(&row, 7)?) {
                plan.skipped.push(SkippedHost {
                    host: label,
                    reason: SkipReason::Credential,
                });
                continue;
            }
            let credential = row[7]
                .as_str()
                .and_then(|id| available.get(id))
                .map(|x| x.0.as_str());
            match (field(&row, 6)?, credential) {
                ("agent", None)
                | ("key", Some("ed25519" | "rsa" | "ecdsa"))
                | ("password", Some("password") | None) => {}
                ("key", None) => {
                    plan.skipped.push(SkippedHost {
                        host: label,
                        reason: SkipReason::MissingKey,
                    });
                    continue;
                }
                _ => return Err(conflict()),
            }
            row[15] = Value::Null;
            row[2] = Value::Null;
            pending.push((id, label, row));
        }
        for _ in 0..4 {
            let previous = ready.clone();
            let mut deferred = vec![];
            for (id, label, row) in pending {
                if !row[8].is_null() && !previous.contains(field(&row, 8)?) {
                    deferred.push((id, label, row));
                    continue;
                }
                let collision = tx
                    .query_row(
                        "SELECT name=?1 AS same_name FROM hosts
                     WHERE name=?1 OR (address=?2 AND port=?3 AND username=?4)
                     ORDER BY same_name DESC LIMIT 1",
                        params![
                            field(&row, 1)?,
                            field(&row, 3)?,
                            row[4].as_i64(),
                            field(&row, 5)?
                        ],
                        |r| r.get::<_, bool>(0),
                    )
                    .optional()
                    .map_err(db_err)?;
                if let Some(same_name) = collision {
                    plan.skipped.push(SkippedHost {
                        host: label,
                        reason: if same_name {
                            SkipReason::Name
                        } else {
                            SkipReason::Endpoint
                        },
                    });
                    continue;
                }
                write_row(
                    &tx,
                    "hosts",
                    HOST,
                    &serde_json::to_string(&row).map_err(|_| conflict())?,
                )?;
                ready.insert(id);
                plan.hosts.push(label);
            }
            pending = deferred;
            if pending.is_empty() {
                break;
            }
        }
        plan.skipped
            .extend(pending.into_iter().map(|(_, host, _)| SkippedHost {
                host,
                reason: SkipReason::Jump,
            }));
        for (id, (kind, summary)) in available {
            let removed=tx.execute("DELETE FROM identities WHERE id=?1 AND kind='password' AND NOT EXISTS(SELECT 1 FROM hosts WHERE identity_id=?1)",[&id]).map_err(db_err)?;
            if removed == 0 {
                // 数量相同时也必须绑定凭据及主机身份，不能确认另一批同名项。
                hash.update(serde_json::to_vec(&id).map_err(|_| conflict())?);
                if kind != "password" {
                    plan.credentials.push(summary);
                }
                plan.keys += 1
            }
        }
        let mut approved_hosts: Vec<_> = ready.into_iter().collect();
        approved_hosts.sort();
        hash.update(serde_json::to_vec(&approved_hosts).map_err(|_| conflict())?);
        hash.update(serde_json::to_vec(&plan).map_err(|_| conflict())?);
        plan.token = hex::encode(hash.finalize());
        if let Some(token) = confirm {
            if token != plan.token {
                return Err(Error::InvalidInput(
                    "备份或本机记录已变更，请重新预览".into(),
                ));
            }
            tx.commit().map_err(db_err)?;
        }
        Ok(plan)
    }

    pub fn export_ssh_config(&self, path: &Path) -> Result<()> {
        let hosts = self.list_hosts()?;
        let mut names = HashMap::new();
        let mut used = HashSet::new();
        for h in hosts.iter().filter(|h| h.id != "local") {
            let safe = |s: &str| {
                !s.is_empty()
                    && !s.starts_with('-')
                    && s.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            };
            let alias = if safe(&h.name) && used.insert(h.name.to_ascii_lowercase()) {
                h.name.clone()
            } else {
                let a = format!("tinyssh-{}", &digest(&h.id)[..12]);
                if !used.insert(a.clone()) {
                    return Err(conflict());
                }
                a
            };
            if !safe(&h.username) || !safe(&h.address.replace(':', "_")) {
                return Err(Error::InvalidInput(format!("无法安全导出 {}", h.name)));
            }
            names.insert(h.id.clone(), alias);
        }
        let mut body = String::new();
        for h in hosts.iter().filter(|h| h.id != "local") {
            body.push_str(&format!(
                "Host {}\n  HostName {}\n  User {}\n  Port {}\n",
                names[&h.id], h.address, h.username, h.port
            ));
            if let Some(jump) = &h.jump_host_id {
                body.push_str(&format!(
                    "  ProxyJump {}\n",
                    names.get(jump).ok_or_else(conflict)?
                ))
            }
            body.push('\n');
        }
        save_new(path, body.as_bytes())
    }
}
