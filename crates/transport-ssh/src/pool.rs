//! Security-context SSH connection pool & `BridgeKey` isolation (TDD §2, WIRE-SPEC §1/§6).
//!
//! Guarantees:
//! - Connections are shared ONLY when every security-domain component of `BridgeKey` matches:
//!   canonical host:port, SSH username, verified host-key fingerprint, auth identity reference,
//!   ordered jump-hop chain, forwarding/auth policy, permission domain, and local client instance.
//! - Zero raw secrets (passwords or private key PEMs) ever appear in `BridgeKey`.
//! - Persistent bridge connections configure a bounded `russh` receive window (`256 KiB`)
//!   linked with application-layer adaptive `STREAM_CREDIT`, preventing multi-MiB SSH-layer
//!   buffering behind Ctrl-C on low-bandwidth links.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use sha2::{Digest, Sha256};

use crate::SshChannel;
use session_api::transport::ChannelHandle;

/// Bounded `russh` receive window size for persistent-session bridge channels (256 KiB vs 2 MiB default).
pub const BRIDGE_RUSSH_WINDOW_SIZE: u32 = 256 * 1024;
/// Maximum SSH channel packet size for bridge streams (32 KiB).
pub const BRIDGE_RUSSH_MAX_PACKET_SIZE: u32 = 32 * 1024;

/// Single jump hop identity inside `BridgeKey` (zero raw secrets).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct JumpKey {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub verified_host_fingerprint: String,
    pub auth_identity_ref: String,
}

impl JumpKey {
    pub fn new(
        host: impl Into<String>,
        port: u16,
        username: impl Into<String>,
        verified_host_fingerprint: impl Into<String>,
        auth_identity_ref: impl Into<String>,
    ) -> Self {
        Self {
            host: normalize_host(&host.into()),
            port,
            username: username.into(),
            verified_host_fingerprint: verified_host_fingerprint.into(),
            auth_identity_ref: auth_identity_ref.into(),
        }
    }
}

/// Complete security-context isolation key for sharing an authenticated SSH connection
/// and persistent-session bridge (TDD §2).
///
/// Any change in target, user, verified host key, auth identity, jump chain, policy,
/// or client instance produces a distinct key and MUST NOT reuse an older connection.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct BridgeKey {
    pub target_host: String,
    pub target_port: u16,
    pub username: String,
    pub verified_host_fingerprint: String,
    /// Opaque credential reference (e.g. `"vault-key:<id>"`, `"password-ref:<host_id>"`, `"ssh-agent"`).
    /// MUST NEVER contain plaintext passwords or private key material.
    pub auth_identity_ref: String,
    pub jump_chain: Vec<JumpKey>,
    pub forwarding_policy: String,
    pub permission_domain: String,
    pub client_instance_id: String,
}

impl BridgeKey {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        target_host: impl Into<String>,
        target_port: u16,
        username: impl Into<String>,
        verified_host_fingerprint: impl Into<String>,
        auth_identity_ref: impl Into<String>,
        jump_chain: Vec<JumpKey>,
        forwarding_policy: impl Into<String>,
        permission_domain: impl Into<String>,
        client_instance_id: impl Into<String>,
    ) -> Self {
        Self {
            target_host: normalize_host(&target_host.into()),
            target_port,
            username: username.into(),
            verified_host_fingerprint: verified_host_fingerprint.into(),
            auth_identity_ref: auth_identity_ref.into(),
            jump_chain,
            forwarding_policy: forwarding_policy.into(),
            permission_domain: permission_domain.into(),
            client_instance_id: client_instance_id.into(),
        }
    }

    /// Deterministic SHA-256 hex digest of this security context (safe for logs & lookup tables).
    pub fn canonical_id(&self) -> String {
        fn feed(h: &mut Sha256, s: &str) {
            h.update((s.len() as u32).to_be_bytes());
            h.update(s.as_bytes());
        }
        let mut h = Sha256::new();
        feed(&mut h, &self.target_host);
        h.update(self.target_port.to_be_bytes());
        feed(&mut h, &self.username);
        feed(&mut h, &self.verified_host_fingerprint);
        feed(&mut h, &self.auth_identity_ref);
        h.update((self.jump_chain.len() as u32).to_be_bytes());
        for hop in &self.jump_chain {
            feed(&mut h, &hop.host);
            h.update(hop.port.to_be_bytes());
            feed(&mut h, &hop.username);
            feed(&mut h, &hop.verified_host_fingerprint);
            feed(&mut h, &hop.auth_identity_ref);
        }
        feed(&mut h, &self.forwarding_policy);
        feed(&mut h, &self.permission_domain);
        feed(&mut h, &self.client_instance_id);
        hex::encode(h.finalize())
    }
}

fn normalize_host(host: &str) -> String {
    host.trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase()
}

/// 同一安全上下文的首次建连串行化；全局锁只保护索引，绝不跨网络等待。
#[derive(Default)]
pub struct BridgeKeyLocks {
    locks: Mutex<HashMap<BridgeKey, Weak<tokio::sync::Mutex<()>>>>,
}

impl BridgeKeyLocks {
    pub async fn acquire(&self, key: &BridgeKey) -> tokio::sync::OwnedMutexGuard<()> {
        let lock = {
            let mut locks = self.locks.lock().unwrap();
            locks.retain(|_, weak| weak.strong_count() > 0);
            if let Some(active) = locks.get(key).and_then(Weak::upgrade) {
                active
            } else {
                let active = Arc::new(tokio::sync::Mutex::new(()));
                locks.insert(key.clone(), Arc::downgrade(&active));
                active
            }
        };
        lock.lock_owned().await
    }
}

/// Security-context scoped SSH connection pool.
///
/// Maps each distinct `BridgeKey` to at most one shared authenticated `SshChannel` transport.
/// Never merges distinct security contexts, even when targeting the same physical IP.
#[derive(Default)]
pub struct SshConnectionPool {
    entries: Mutex<HashMap<BridgeKey, Weak<SshChannel>>>,
    opening: BridgeKeyLocks,
}

impl SshConnectionPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn connect_bridge(
        &self,
        resolve_key: impl Fn() -> session_api::Result<BridgeKey>,
        target: crate::SshTarget,
    ) -> session_api::Result<(BridgeKey, Arc<SshChannel>)> {
        // 首连等待信任确认时，后来的请求可能已读到新指纹。等待用的键允许跨
        // 这次变更，查表及登记则必须使用完整安全上下文，不能复用旧指纹。
        let mut opening = resolve_key()?;
        opening.verified_host_fingerprint.clear();
        for hop in &mut opening.jump_chain {
            hop.verified_host_fingerprint.clear();
        }
        let _guard = self.opening.acquire(&opening).await;
        let mut key = resolve_key()?;
        if let Some(channel) = self.get_alive(&key).await {
            return Ok((key, channel));
        }
        let channel = SshChannel::connect_for_bridge(target).await?;
        let Some(fp) = channel.seen_fingerprint().await else {
            let _ = channel.close().await;
            return Err(session_api::Error::ConnectFailed(
                "missing verified SSH fingerprint".into(),
            ));
        };
        key.verified_host_fingerprint = fp;
        {
            let fingerprints = channel.hop_fingerprints.lock().await;
            if fingerprints.len() != key.jump_chain.len() {
                drop(fingerprints);
                let _ = channel.close().await;
                return Err(session_api::Error::ConnectFailed(
                    "SSH jump chain changed".into(),
                ));
            }
            for (hop, fp) in key.jump_chain.iter_mut().zip(fingerprints.iter()) {
                hop.verified_host_fingerprint.clone_from(fp);
            }
        }
        self.insert(key.clone(), Arc::clone(&channel));
        Ok((key, channel))
    }

    /// Look up a live pooled SSH connection for an exact `BridgeKey`.
    /// Evicts and returns `None` if the stored channel is no longer alive.
    pub async fn get_alive(&self, key: &BridgeKey) -> Option<Arc<SshChannel>> {
        let candidate = {
            let guard = self.entries.lock().unwrap();
            guard.get(key).and_then(Weak::upgrade)
        }?;
        if candidate.is_alive().await
            && candidate.seen_fingerprint().await.as_ref() == Some(&key.verified_host_fingerprint)
            && candidate.hop_fingerprints.lock().await.iter().eq(key
                .jump_chain
                .iter()
                .map(|hop| &hop.verified_host_fingerprint))
        {
            Some(candidate)
        } else {
            let mut guard = self.entries.lock().unwrap();
            if guard
                .get(key)
                .is_some_and(|existing| existing.ptr_eq(&Arc::downgrade(&candidate)))
            {
                guard.remove(key);
            }
            None
        }
    }

    /// Insert or replace the pooled SSH connection for `key`.
    pub fn insert(&self, key: BridgeKey, channel: Arc<SshChannel>) -> Option<Arc<SshChannel>> {
        let mut guard = self.entries.lock().unwrap();
        guard.retain(|_, entry| entry.strong_count() > 0);
        guard
            .insert(key, Arc::downgrade(&channel))
            .and_then(|prev| prev.upgrade())
    }

    /// Explicitly evict a connection (e.g. on disconnect, policy change, or logout).
    pub fn evict(&self, key: &BridgeKey) -> Option<Arc<SshChannel>> {
        let mut guard = self.entries.lock().unwrap();
        guard.remove(key).and_then(|entry| entry.upgrade())
    }

    /// Evict all dead entries and return the count removed.
    pub fn evict_dead(&self) -> usize {
        let mut guard = self.entries.lock().unwrap();
        let before = guard.len();
        guard.retain(|_, ch| ch.upgrade().is_some_and(|c| c.is_transport_alive()));
        before - guard.len()
    }

    /// 编辑主机时摘除匹配的连接。正在使用的标签保留至用户关闭。
    pub fn evict_matching(&self, matches: impl Fn(&BridgeKey) -> bool) {
        self.entries.lock().unwrap().retain(|key, entry| {
            let Some(channel) = entry.upgrade() else {
                return false;
            };
            if !matches(key) {
                return true;
            }
            channel
                .retired
                .store(true, std::sync::atomic::Ordering::SeqCst);
            false
        });
    }

    /// 退出时不等待最后一个订阅者释放引用，不在索引锁内等待网络。
    pub async fn shutdown(&self) {
        let channels: Vec<_> = self
            .entries
            .lock()
            .unwrap()
            .drain()
            .filter_map(|(_, weak)| weak.upgrade())
            .collect();
        futures::future::join_all(channels.iter().map(|ch| ch.close())).await;
    }

    pub fn len(&self) -> usize {
        self.entries
            .lock()
            .unwrap()
            .values()
            .filter(|ch| ch.strong_count() > 0)
            .count()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_bridge_config;

    #[tokio::test]
    async fn concurrent_open_serializes_only_the_same_identity_and_survives_cancellation() {
        let locks = BridgeKeyLocks::default();
        let key = sample_key();
        let mut other = key.clone();
        other.username = "bob".to_owned();
        let first = locks.acquire(&key).await;
        let mut waiting = Box::pin(locks.acquire(&key));
        tokio::select! {
            biased;
            _ = &mut waiting => panic!("同一身份不应重复握手"),
            _ = locks.acquire(&other) => (),
        }
        drop(waiting);
        drop(first);
        let _again = locks.acquire(&key).await;
        assert_eq!(locks.locks.lock().unwrap().len(), 1);
    }

    fn sample_key() -> BridgeKey {
        BridgeKey::new(
            "GPU-01.Internal",
            22,
            "alice",
            "SHA256:abc123",
            "vault-key:k1",
            vec![JumpKey::new(
                "bastion.internal",
                2222,
                "jumpuser",
                "SHA256:jump999",
                "ssh-agent",
            )],
            "forward:none",
            "default",
            "client-inst-1",
        )
    }

    #[test]
    fn bridge_key_canonicalizes_host_and_isolates_every_security_dimension() {
        let k1 = sample_key();
        // Same host in different case / IPv6 brackets canonicalizes identically
        let mut k_same = sample_key();
        k_same.target_host = normalize_host("gpu-01.internal");
        assert_eq!(k1, k_same);
        assert_eq!(k1.canonical_id(), k_same.canonical_id());

        // Changing ANY security dimension MUST produce a distinct key (T23)
        let mut diff_user = sample_key();
        diff_user.username = "bob".into();
        assert_ne!(k1, diff_user);
        assert_ne!(k1.canonical_id(), diff_user.canonical_id());

        let mut diff_fp = sample_key();
        diff_fp.verified_host_fingerprint = "SHA256:rotated".into();
        assert_ne!(k1, diff_fp);

        let mut diff_auth = sample_key();
        diff_auth.auth_identity_ref = "vault-key:k2".into();
        assert_ne!(k1, diff_auth);

        let mut diff_jump = sample_key();
        diff_jump.jump_chain.clear();
        assert_ne!(k1, diff_jump);

        let mut diff_policy = sample_key();
        diff_policy.forwarding_policy = "forward:local".into();
        assert_ne!(k1, diff_policy);

        let mut diff_inst = sample_key();
        diff_inst.client_instance_id = "client-inst-2".into();
        assert_ne!(k1, diff_inst);
    }

    #[test]
    fn bridge_russh_config_bounds_receive_window() {
        let cfg = ssh_bridge_config();
        assert_eq!(cfg.window_size, BRIDGE_RUSSH_WINDOW_SIZE);
        assert_eq!(cfg.maximum_packet_size, BRIDGE_RUSSH_MAX_PACKET_SIZE);
        assert!(cfg.window_size <= 256 * 1024);
    }
}
