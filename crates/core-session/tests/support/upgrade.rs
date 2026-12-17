//! Only the disposable SSH container fixture supplies this previous binary.
use super::*;
use core_session::installer::VersionState;
use std::path::Path;

async fn observe(m: &SessionManager, direct: &str) -> String {
    let state = exec_fresh_str(
        m,
        direct,
        r#"
        set -e
        cd "$HOME/.tinyssh/sessiond"
        readlink current
        sha256sum current/tinyssh-sessiond
        pgrep -u "$(id -u)" -f '^/.*tinyssh-sessiond daemon ' | head -1
        find . -name '*.tmp.*' -print
    "#,
    )
    .await;
    assert_eq!(
        state.lines().count(),
        3,
        "missing daemon or staging leftovers: {state}"
    );
    assert!(state.lines().nth(2).unwrap().parse::<u32>().unwrap() > 0);
    state
}

pub(super) async fn run(
    m: &SessionManager,
    direct: &str,
    host: &str,
    manifest: &DaemonManifest,
    sk: &SigningKey,
    binary: &[u8],
    previous: &Path,
) {
    assert_eq!(
        env_req("TINYSSH_LIVE_ADDRESS").as_deref(),
        Some("127.0.0.1")
    );
    assert_eq!(env_req("TINYSSH_LIVE_USER").as_deref(), Some("tester"));
    assert!(env_req("TINYSSH_LIVE_DB").is_none());
    let old = std::fs::read(previous).unwrap();
    let probe = m.probe_persistent_host(direct).await.unwrap();
    assert_eq!(probe.version_state, VersionState::Older, "{probe:?}");
    let (sid, _) = m
        .open_persistent_session(&human(), &host.to_owned(), None, Some("upgrade-job"))
        .await
        .unwrap();
    m.send_keys(
        &human(),
        sid.clone(),
        "i=0; while true; do i=$((i+1)); printf 'JOB_%s_%s\\n' $$ $i; sleep 0.3; done\r",
    )
    .await
    .unwrap();
    let progress = async || {
        let last = m.read_screen(&human(), sid.clone()).await.unwrap();
        last.text
            .lines()
            .filter_map(|l| l.trim().strip_prefix("JOB_")?.split_once('_'))
            .filter_map(|(pid, n)| Some((pid.parse::<u32>().ok()?, n.parse::<u32>().ok()?)))
            .next_back()
    };
    let wait_progress = async |prior: u32| {
        for _ in 0..60 {
            if let Some((pid, n)) = progress().await {
                if n > prior {
                    return (pid, n);
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("running job stalled at {prior}");
    };
    let (pid, mut n) = wait_progress(0).await;
    let initial = observe(m, direct).await;
    assert!(initial.contains(&hex::encode(Sha256::digest(&old))));
    let key = format!(
        "v2.persistent.min_release_seq.{}.{}",
        probe.target_os, probe.target_arch
    );
    let vault = &m.center.vault;
    vault.set_setting(&key, "99").unwrap();
    let dir = tempfile::tempdir().unwrap();
    for case in [
        "signature",
        "truncated",
        "rollback",
        "damaged-floor",
        "wrong-binary",
        "valid",
    ] {
        let mut metadata = manifest.clone();
        let mut body = binary;
        match case {
            "rollback" => metadata.release_seq = 98,
            "damaged-floor" => vault.set_setting(&key, "damaged").unwrap(),
            "truncated" => body = &binary[..binary.len() / 2],
            "wrong-binary" => {
                body = &old;
                metadata.size_bytes = body.len() as u64;
                metadata.sha256 = hex::encode(Sha256::digest(body));
            }
            _ => {}
        }
        let raw = serde_json::to_vec(&metadata).unwrap();
        let mut sig = sk.sign(&raw).to_bytes();
        if case == "signature" {
            sig[0] ^= 1;
        }
        for (file, bytes) in [
            ("tinyssh-sessiond", body),
            ("tinyssh-sessiond.manifest.json", raw.as_slice()),
            ("tinyssh-sessiond.manifest.json.sig", sig.as_slice()),
        ] {
            std::fs::write(dir.path().join(file), bytes).unwrap();
        }
        let result = m.install_persistent_daemon(direct, Some(dir.path())).await;
        let state = observe(m, direct).await;
        let (same, next) = wait_progress(n).await;
        assert_eq!(same, pid);
        let seq = vault.get_setting(&key).unwrap().unwrap();
        if case == "valid" {
            let report = result.unwrap();
            assert_eq!(report.sha256, manifest.sha256);
            assert!(state.contains(&manifest.sha256));
            assert_eq!(state.lines().nth(2), initial.lines().nth(2));
            assert_eq!(seq, "100");
            assert_eq!(
                m.probe_persistent_host(direct).await.unwrap().version_state,
                VersionState::Current
            );
        } else {
            let error = result.expect_err(case);
            eprintln!("[G13] rejected {case}: {error}");
            assert_eq!(initial, state);
            if case == "damaged-floor" {
                assert_eq!(seq, "damaged");
                vault.set_setting(&key, "99").unwrap();
            } else {
                assert_eq!(seq, "99");
            }
        }
        eprintln!(
            "[G13] {case} daemon={} shell={pid} counter={n}->{next} seq={seq}",
            state.lines().nth(2).unwrap()
        );
        n = next;
    }
}
