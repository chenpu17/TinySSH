//! Split GBK input/output across packet boundaries in a disposable SSH container.
use super::*;

pub(super) async fn run(m: &SessionManager, source: &str) {
    let h = m
        .list_hosts(&human())
        .await
        .unwrap()
        .into_iter()
        .find(|h| h.id == source)
        .unwrap();
    let host_id = m
        .upsert_host(
            &human(),
            HostDraft {
                id: None,
                name: "test-gbk".into(),
                address: h.address,
                port: Some(h.port),
                username: h.username,
                auth: AuthDraft::Key {
                    identity_id: h.identity_id.unwrap(),
                },
                tags: vec![],
                charset: Charset::Gbk,
                shell_integration: Some(true),
                jump_host_id: None,
                startup_command: None,
            },
        )
        .await
        .unwrap();
    let direct = m
        .create_session(
            &human(),
            CreateSessionReq {
                host_id: host_id.clone(),
            },
        )
        .await
        .unwrap();
    let (persistent, _) = m
        .open_persistent_session(&human(), &host_id, None, Some("gbk"))
        .await
        .unwrap();
    for (mode, sid) in [("direct", direct), ("persistent", persistent)] {
        // Do not put the expected marker in the echoed command.
        m.send_keys(&human(), sid.clone(),
            "stty -echo; printf 'READY_%s\\n' GBK; IFS= read -r data; stty echo; printf 'HEX_'; printf %s \"$data\" | od -An -tx1 | tr -d ' \\n'; printf '\\nOUT_\\326'; sleep 0.15; printf '\\320\\316\\304\\n'\r"
        ).await.unwrap();
        wait_screen_contains(m, &sid, "READY_GBK", Duration::from_secs(5)).await;
        m.send_keys(&human(), sid.clone(), "中文\r").await.unwrap();
        let screen = wait_screen_contains(m, &sid, "OUT_中文", Duration::from_secs(5)).await;
        assert!(
            screen.text.contains("HEX_d6d0cec4"),
            "unexpected input bytes: {}",
            screen.text
        );
        assert_eq!(screen.text.matches("OUT_中文").count(), 1);
        eprintln!("[G09] {mode} GBK exact input and split output ok");
        m.send_keys(&human(), sid.clone(), "exit\r").await.unwrap();
        m.close_session(&human(), sid).await.unwrap();
    }
}
