//! Signed `tinyssh-sessiond` release manifest & artifact verifier (TDD §6, T28).
//!
//! Enforces strict TDD §6 verification order:
//! 1. Verify signature over raw canonical manifest bytes against a trusted key root.
//! 2. Parse strict schema (`schema_version == 1`), size budget (`<= 5 MiB`), and protocol window.
//! 3. Check target OS / arch / ABI compatibility and anti-downgrade `release_seq`.
//! 4. Verify actual binary artifact length and SHA-256 hash before any remote upload or install.

use std::collections::HashMap;

use ed25519_dalek::{Signature, VerifyingKey};
use remote_protocol::preface::negotiate_major;
use remote_protocol::{MAX_SUPPORTED_MAJOR, MIN_SUPPORTED_MAJOR};
use session_api::DaemonManifest;
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Supported manifest schema version.
pub const MANIFEST_SCHEMA_VERSION: u32 = 1;
/// Hard ceiling on `tinyssh-sessiond` release binary size (5 MiB gate, VALIDATION-PLAN §3).
pub const MAX_DAEMON_ARTIFACT_BYTES: u64 = 5 * 1024 * 1024;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ManifestError {
    #[error("signature verification failed for key_id {key_id:?}: {reason}")]
    InvalidSignature { key_id: String, reason: String },

    #[error("invalid manifest JSON or schema: {0}")]
    InvalidSchema(String),

    #[error("unsupported manifest schema_version {0}")]
    UnsupportedSchemaVersion(u32),

    #[error("target mismatch: expected {expected_os}/{expected_arch}/{expected_abi}, got {actual_os}/{actual_arch}/{actual_abi}")]
    TargetMismatch {
        expected_os: String,
        expected_arch: String,
        expected_abi: String,
        actual_os: String,
        actual_arch: String,
        actual_abi: String,
    },

    #[error("downgrade rejected: release_seq {actual} < minimum {min_allowed}")]
    DowngradeRejected { actual: u64, min_allowed: u64 },

    #[error(
        "protocol major range {min}..={max} incompatible with client {client_min}..={client_max}"
    )]
    IncompatibleProtocol {
        min: u16,
        max: u16,
        client_min: u16,
        client_max: u16,
    },

    #[error(
        "artifact size {size} exceeds hard limit {MAX_DAEMON_ARTIFACT_BYTES} bytes or is zero"
    )]
    InvalidArtifactSize { size: u64 },

    #[error("artifact byte length mismatch: manifest declares {expected}, actual {actual}")]
    ArtifactLengthMismatch { expected: u64, actual: u64 },

    #[error("artifact SHA-256 mismatch: expected {expected}, actual {actual}")]
    ArtifactHashMismatch { expected: String, actual: String },
}

/// Target remote host platform tuple probed prior to installation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetPlatform {
    pub os: String,
    pub arch: String,
    pub abi: String,
}

impl TargetPlatform {
    pub fn new(os: impl Into<String>, arch: impl Into<String>, abi: impl Into<String>) -> Self {
        Self {
            os: os.into(),
            arch: arch.into(),
            abi: abi.into(),
        }
    }
}

/// Pluggable signature verifier bound to trusted release public keys (rotatable by `key_id`).
/// Signature is ALWAYS checked over the exact raw manifest bytes before any JSON re-serialization.
pub trait ManifestSignatureVerifier: Send + Sync {
    fn verify(
        &self,
        key_id: &str,
        raw_manifest_bytes: &[u8],
        signature: &[u8],
    ) -> Result<(), String>;
}

/// Production Ed25519 manifest signature verifier supporting multi-key rotation by `key_id`.
///
/// Uses `VerifyingKey::verify_strict` over raw canonical `.manifest.json` bytes and rejects:
/// - Unknown / revoked `key_id`
/// - Signature length != 64 bytes
/// - Any malleable or invalid Ed25519 signature
#[derive(Debug, Clone, Default)]
pub struct Ed25519ManifestVerifier {
    keys: HashMap<String, VerifyingKey>,
}

impl Ed25519ManifestVerifier {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a trusted 32-byte Ed25519 public key (64-char hex) under `key_id`.
    pub fn add_hex_key(
        &mut self,
        key_id: impl Into<String>,
        pubkey_hex: &str,
    ) -> Result<(), String> {
        let bytes = hex::decode(pubkey_hex.trim())
            .map_err(|e| format!("invalid hex ed25519 public key: {e}"))?;
        let arr: [u8; 32] = bytes.try_into().map_err(|_| {
            "ed25519 public key must be exactly 32 bytes (64 hex chars)".to_string()
        })?;
        let vk = VerifyingKey::from_bytes(&arr)
            .map_err(|e| format!("invalid ed25519 public key point: {e}"))?;
        self.keys.insert(key_id.into(), vk);
        Ok(())
    }

    pub fn from_hex_keys(entries: &[(&str, &str)]) -> Result<Self, String> {
        let mut out = Self::new();
        for (id, hex_pk) in entries {
            out.add_hex_key(*id, hex_pk)?;
        }
        Ok(out)
    }

    pub fn key_count(&self) -> usize {
        self.keys.len()
    }

    /// Build the default release signature verifier from:
    /// 1. Compile-time pinned public key (`TINYSSH_SESSIOND_PUBKEY_HEX` + optional `TINYSSH_SESSIOND_KEY_ID`);
    /// 2. Runtime trusted keys override (`TINYSSH_SESSIOND_TRUSTED_KEYS="key_id=<64hex>,..."`),
    ///    enabling enterprise self-hosted release mirrors or deterministic testing without
    ///    weakening signature verification.
    pub fn default_release_verifier() -> Self {
        let mut verifier = Self::new();
        if let Some(pk) = option_env!("TINYSSH_SESSIOND_PUBKEY_HEX") {
            let trimmed = pk.trim();
            if !trimmed.is_empty() {
                let key_id = option_env!("TINYSSH_SESSIOND_KEY_ID")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("tinyssh-sessiond-release-2026-v1");
                let _ = verifier.add_hex_key(key_id, trimmed);
            }
        }
        if let Ok(extra) = std::env::var("TINYSSH_SESSIOND_TRUSTED_KEYS") {
            for entry in extra.split(',') {
                let entry = entry.trim();
                if let Some((k, v)) = entry.split_once('=') {
                    let k = k.trim();
                    let v = v.trim();
                    if !k.is_empty() && !v.is_empty() {
                        let _ = verifier.add_hex_key(k, v);
                    }
                }
            }
        }
        verifier
    }
}

impl ManifestSignatureVerifier for Ed25519ManifestVerifier {
    fn verify(
        &self,
        key_id: &str,
        raw_manifest_bytes: &[u8],
        signature: &[u8],
    ) -> Result<(), String> {
        let vk = self
            .keys
            .get(key_id)
            .ok_or_else(|| format!("untrusted or unknown key_id: {key_id}"))?;
        let sig_bytes: [u8; 64] = signature.try_into().map_err(|_| {
            format!(
                "invalid Ed25519 signature length {} (expected 64)",
                signature.len()
            )
        })?;
        let sig = Signature::from_bytes(&sig_bytes);
        vk.verify_strict(raw_manifest_bytes, &sig)
            .map_err(|e| format!("Ed25519 signature verification failed: {e}"))
    }
}

/// Verify a signed `tinyssh-sessiond` manifest and local binary payload in strict TDD §6 order.
pub fn verify_manifest_and_artifact(
    raw_manifest_bytes: &[u8],
    signature: &[u8],
    verifier: &dyn ManifestSignatureVerifier,
    expected_target: &TargetPlatform,
    min_release_seq: u64,
    artifact_bytes: &[u8],
) -> Result<DaemonManifest, ManifestError> {
    // Parse strictly to read `key_id`, then immediately verify signature over RAW manifest bytes
    // before trusting ANY field! (Zero re-serialization ambiguity.)
    let manifest: DaemonManifest = serde_json::from_slice(raw_manifest_bytes)
        .map_err(|e| ManifestError::InvalidSchema(e.to_string()))?;

    // 1. Cryptographic signature verification over raw canonical bytes
    verifier
        .verify(&manifest.key_id, raw_manifest_bytes, signature)
        .map_err(|reason| ManifestError::InvalidSignature {
            key_id: manifest.key_id.clone(),
            reason,
        })?;

    // 2. Schema, size & protocol compatibility checks
    if manifest.schema_version != MANIFEST_SCHEMA_VERSION {
        return Err(ManifestError::UnsupportedSchemaVersion(
            manifest.schema_version,
        ));
    }
    if manifest.size_bytes == 0 || manifest.size_bytes > MAX_DAEMON_ARTIFACT_BYTES {
        return Err(ManifestError::InvalidArtifactSize {
            size: manifest.size_bytes,
        });
    }
    if manifest.sha256.len() != 64
        || !manifest
            .sha256
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
    {
        return Err(ManifestError::InvalidSchema(
            "manifest sha256 must be 64 lowercase hex chars".into(),
        ));
    }
    if negotiate_major(
        MIN_SUPPORTED_MAJOR,
        MAX_SUPPORTED_MAJOR,
        manifest.min_protocol_major,
        manifest.max_protocol_major,
    )
    .is_err()
    {
        return Err(ManifestError::IncompatibleProtocol {
            min: manifest.min_protocol_major,
            max: manifest.max_protocol_major,
            client_min: MIN_SUPPORTED_MAJOR,
            client_max: MAX_SUPPORTED_MAJOR,
        });
    }

    // 3. Target platform & anti-downgrade check
    if manifest.target_os != expected_target.os
        || manifest.target_arch != expected_target.arch
        || manifest.abi != expected_target.abi
    {
        return Err(ManifestError::TargetMismatch {
            expected_os: expected_target.os.clone(),
            expected_arch: expected_target.arch.clone(),
            expected_abi: expected_target.abi.clone(),
            actual_os: manifest.target_os,
            actual_arch: manifest.target_arch,
            actual_abi: manifest.abi,
        });
    }
    if manifest.release_seq < min_release_seq {
        return Err(ManifestError::DowngradeRejected {
            actual: manifest.release_seq,
            min_allowed: min_release_seq,
        });
    }

    // 4. Local binary artifact byte-length + SHA-256 verification
    let actual_len = artifact_bytes.len() as u64;
    if actual_len != manifest.size_bytes {
        return Err(ManifestError::ArtifactLengthMismatch {
            expected: manifest.size_bytes,
            actual: actual_len,
        });
    }
    let actual_hash = hex::encode(Sha256::digest(artifact_bytes));
    if actual_hash != manifest.sha256 {
        return Err(ManifestError::ArtifactHashMismatch {
            expected: manifest.sha256,
            actual: actual_hash,
        });
    }

    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestHmacLikeVerifier {
        trusted_key_id: String,
        secret_tag: Vec<u8>,
    }

    impl TestHmacLikeVerifier {
        fn sign(&self, raw: &[u8]) -> Vec<u8> {
            let mut h = Sha256::new();
            h.update(&self.secret_tag);
            h.update(raw);
            h.finalize().to_vec()
        }
    }

    impl ManifestSignatureVerifier for TestHmacLikeVerifier {
        fn verify(&self, key_id: &str, raw: &[u8], sig: &[u8]) -> Result<(), String> {
            if key_id != self.trusted_key_id {
                return Err("untrusted key_id".into());
            }
            if self.sign(raw) != sig {
                return Err("bad signature".into());
            }
            Ok(())
        }
    }

    #[test]
    fn t28_manifest_verifier_enforces_sig_target_downgrade_size_and_hash() {
        let artifact = b"ELF-mock-tinyssh-sessiond-binary-bytes";
        let sha256 = hex::encode(Sha256::digest(artifact));
        let verifier = TestHmacLikeVerifier {
            trusted_key_id: "tinyssh-release-2026-v1".into(),
            secret_tag: b"test-root-key".to_vec(),
        };
        let target = TargetPlatform::new("linux", "x86_64", "musl");

        let manifest = DaemonManifest {
            schema_version: 1,
            version: "2.0.0-alpha.1".into(),
            release_seq: 10,
            target_os: "linux".into(),
            target_arch: "x86_64".into(),
            abi: "musl".into(),
            size_bytes: artifact.len() as u64,
            sha256,
            min_protocol_major: 2,
            max_protocol_major: 2,
            build_commit: "0a971d5".into(),
            key_id: "tinyssh-release-2026-v1".into(),
        };
        let raw = serde_json::to_vec(&manifest).unwrap();
        let sig = verifier.sign(&raw);

        // 1. Valid manifest + artifact passes
        let ok = verify_manifest_and_artifact(&raw, &sig, &verifier, &target, 10, artifact)
            .expect("valid signed manifest must pass");
        assert_eq!(ok.version, "2.0.0-alpha.1");

        // 2. Tampered signature rejected
        let mut bad_sig = sig.clone();
        bad_sig[0] ^= 0xff;
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &bad_sig, &verifier, &target, 10, artifact),
            Err(ManifestError::InvalidSignature { .. })
        ));

        // 3. Wrong target architecture rejected
        let wrong_arch = TargetPlatform::new("linux", "aarch64", "musl");
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &sig, &verifier, &wrong_arch, 10, artifact),
            Err(ManifestError::TargetMismatch { .. })
        ));

        // 4. Downgrade rejected
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &sig, &verifier, &target, 11, artifact),
            Err(ManifestError::DowngradeRejected {
                actual: 10,
                min_allowed: 11
            })
        ));

        // 5. Tampered binary payload rejected
        let mut tampered = artifact.to_vec();
        tampered[0] ^= 0x01;
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &sig, &verifier, &target, 10, &tampered),
            Err(ManifestError::ArtifactHashMismatch { .. })
        ));
    }

    #[test]
    fn ed25519_manifest_verifier_cryptographic_verification_and_key_rotation() {
        use ed25519_dalek::{Signer, SigningKey};

        let sk1 = SigningKey::from_bytes(&[0x11u8; 32]);
        let sk2 = SigningKey::from_bytes(&[0x22u8; 32]);
        let pk1_hex = hex::encode(sk1.verifying_key().to_bytes());
        let pk2_hex = hex::encode(sk2.verifying_key().to_bytes());

        let verifier = Ed25519ManifestVerifier::from_hex_keys(&[
            ("tinyssh-2026-k1", &pk1_hex),
            ("tinyssh-2026-k2", &pk2_hex),
        ])
        .unwrap();
        assert_eq!(verifier.key_count(), 2);

        let artifact = b"ELF-ed25519-signed-tinyssh-sessiond";
        let sha256 = hex::encode(Sha256::digest(artifact));
        let target = TargetPlatform::new("linux", "aarch64", "musl");

        let manifest = DaemonManifest {
            schema_version: 1,
            version: "2.0.0".into(),
            release_seq: 1,
            target_os: "linux".into(),
            target_arch: "aarch64".into(),
            abi: "musl".into(),
            size_bytes: artifact.len() as u64,
            sha256,
            min_protocol_major: 2,
            max_protocol_major: 2,
            build_commit: "4f5e8e3".into(),
            key_id: "tinyssh-2026-k2".into(),
        };
        let raw = serde_json::to_vec(&manifest).unwrap();
        let sig = sk2.sign(&raw).to_bytes();

        // Valid Ed25519 signature under rotated key k2 passes
        let ok = verify_manifest_and_artifact(&raw, &sig, &verifier, &target, 1, artifact)
            .expect("valid Ed25519 signature must pass");
        assert_eq!(ok.key_id, "tinyssh-2026-k2");

        // Wrong key (signed by k1 while manifest claims k2) rejected
        let wrong_sig = sk1.sign(&raw).to_bytes();
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &wrong_sig, &verifier, &target, 1, artifact),
            Err(ManifestError::InvalidSignature { .. })
        ));

        // 1-bit tampered raw manifest rejected
        let mut tampered_raw = raw.clone();
        tampered_raw[5] ^= 0x01;
        assert!(
            verify_manifest_and_artifact(&tampered_raw, &sig, &verifier, &target, 1, artifact)
                .is_err()
        );

        // Truncated signature rejected
        assert!(matches!(
            verify_manifest_and_artifact(&raw, &sig[..63], &verifier, &target, 1, artifact),
            Err(ManifestError::InvalidSignature { .. })
        ));
    }
}
