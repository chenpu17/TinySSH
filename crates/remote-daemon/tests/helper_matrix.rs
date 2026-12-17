//! Optional upgrade check. Only use the disposable container in helper-matrix.sh.
use remote_protocol::{
    client::BridgeClient,
    id::{Geometry, Id128},
    messages::*,
};
use std::{process::Stdio, time::Duration};
use tokio::process::Command;

async fn shell(id: &str, cmd: &str) -> String {
    let out = Command::new("docker")
        .args(["exec", id, "sh", "-ec", cmd])
        .output()
        .await
        .unwrap();
    assert!(
        out.status.success(),
        "status={} stdout={:?} stderr={:?}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

async fn bridge(id: &str) -> (tokio::process::Child, BridgeClient) {
    let mut proc = Command::new("docker")
        .args(["exec", "-i", id, "/tmp/current/tinyssh-sessiond", "bridge"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let client = BridgeClient::connect(
        proc.stdout.take().unwrap(),
        proc.stdin.take().unwrap(),
        Duration::from_secs(8),
    )
    .await
    .unwrap();
    (proc, client)
}

#[tokio::test]
#[ignore = "scripts/ci/helper-matrix.sh"]
async fn helper_matrix() {
    let id = std::env::var("TINYSSH_HELPER_CONTAINER").unwrap();
    assert_eq!(id.len(), 64);
    assert!(id.bytes().all(|c| c.is_ascii_hexdigit()));
    shell(&id, "test -f /tmp/tinyssh-upgrade-fixture").await;
    let (_old, old) = bridge(&id).await;
    assert!(old.hello_ok().daemon_version.is_none());
    assert!(!old
        .hello_ok()
        .caps
        .iter()
        .any(|c| c == CAP_FOREGROUND_AGENT_V1));
    let job = old
        .create(
            Id128::random(),
            "kept",
            Geometry::new(80, 24),
            TerminalProfile::default(),
        )
        .await
        .unwrap();
    shell(&id, "ln -sfn /tmp/new /tmp/current").await;
    let (_pending, pending) = bridge(&id).await;
    assert!(pending.hello_ok().daemon_version.is_none());
    assert_eq!(
        pending.hello_ok().daemon_instance,
        old.hello_ok().daemon_instance
    );
    assert!(pending
        .list()
        .await
        .unwrap()
        .entries
        .iter()
        .any(|e| e.session_id == job.session_id
            && e.session_epoch == job.session_epoch
            && e.lifecycle == SessionLifecycle::Running));
    old.terminate(Terminate {
        op_id: Id128::random(),
        session_id: job.session_id,
        session_epoch: job.session_epoch,
        termination_policy: TerminationPolicy::GracefulThenKill,
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(old
        .list()
        .await
        .unwrap()
        .entries
        .iter()
        .all(|e| e.lifecycle != SessionLifecycle::Running));
    shell(
        &id,
        "kill $(pgrep -f '^/tmp/.*tinyssh-sessiond daemon ' | head -1); sleep 1",
    )
    .await;
    let (_first, first) = bridge(&id).await;
    let (_second, second) = bridge(&id).await;
    assert_eq!(
        first.hello_ok().daemon_version.as_deref(),
        Some(env!("CARGO_PKG_VERSION"))
    );
    assert!(first
        .hello_ok()
        .caps
        .iter()
        .any(|c| c == CAP_FOREGROUND_AGENT_V1));
    assert_eq!(
        first.hello_ok().daemon_instance,
        second.hello_ok().daemon_instance
    );
    assert_ne!(
        old.hello_ok().daemon_instance,
        first.hello_ok().daemon_instance
    );
    for n in 1..=3 {
        first
            .create(
                Id128::random(),
                format!("sample-{n}"),
                Geometry::new(80, 24),
                TerminalProfile::default(),
            )
            .await
            .unwrap();
        if n == 2 {
            continue;
        }
        assert_eq!(second.list().await.unwrap().entries.len(), n);
        let sample = shell(
            &id,
            r#"pid=$(pgrep -f '^/tmp/.*tinyssh-sessiond daemon ')
            bridges=$(pgrep -f '^/tmp/.*tinyssh-sessiond bridge' | wc -l)
            test "$bridges" -ge 2
            sleep 1
            # RSS may change during the 500 ms CPU interval. Compare the exact
            # status snapshot read by the probe, independently checking its PID.
            snapshot=$(mktemp)
            trap 'rm -f "$snapshot"' EXIT
            expected="/proc/$pid/status"
            awk() {
                if [ "$#" -eq 2 ] && [ "$2" = "$expected" ]; then
                    cat "$expected" > "$snapshot" || return 1
                    command awk "$1" "$snapshot"
                else
                    command awk "$@"
                fi
            }
            out=$(. /tmp/usage.sh)
            rss=$(sed -n 's/^VmRSS:[[:space:]]*\([0-9]*\) kB/\1/p' "$snapshot")
            test -n "$rss"
            echo "pid=$pid bridges=$bridges rss=$rss $out"
            test "${out##* }" = "$rss"
            if sh /tmp/restricted.sh; then exit 1; fi"#,
        )
        .await;
        eprintln!("sessions={n} {sample}");
    }
}
