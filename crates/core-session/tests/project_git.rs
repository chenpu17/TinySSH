//! 真实 Git + 会话 transport，仓库、HOME、身份与目标目录均在临时目录中。
#![cfg(unix)]
use core_session::{GitAction, GitRequest, GitResponse, SessionManager};
use session_api::{Actor, CreateSessionReq, SessionApi};
use std::{fs, process::Command};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn real_git_diff_and_checked_worktree() {
    if !std::path::Path::new("/bin/bash").exists()
        || Command::new("git").arg("--version").output().is_err()
    {
        eprintln!("需要 Bash 和 Git");
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    std::env::set_var("HOME", home);
    std::env::set_var("SHELL", "/bin/bash");
    std::env::set_var(
        "TINYSSH_MASTER_KEY",
        uuid::Uuid::new_v4().simple().to_string().repeat(2),
    );
    let dir = home.join("Project 甲");
    fs::create_dir(&dir).unwrap();
    let git = |args: &[&str]| {
        let result = Command::new("git")
            .env_clear()
            .env("HOME", home)
            .env("PATH", "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .current_dir(&dir)
            .args(args)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{args:?} {}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_string()
    };
    git(&["init", "-b", "main"]);
    let file = "中文 file.txt";
    fs::write(dir.join(file), "base\n").unwrap();
    fs::write(dir.join("binary"), b"x\0").unwrap();
    fs::write(dir.join("large.txt"), "small\n").unwrap();
    git(&["add", "--", file, "binary", "large.txt"]);
    git(&[
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "initial",
    ]);
    let head = git(&["rev-parse", "HEAD"]);
    fs::write(dir.join(file), "index\n").unwrap();
    git(&["add", "--", file]);
    fs::write(dir.join(file), "worktree\n").unwrap();
    fs::write(dir.join("binary"), b"y\0").unwrap();
    fs::write(dir.join("untracked"), "synthetic\n").unwrap();
    let mgr = SessionManager::open(&home.join("test.db")).unwrap();
    let sid = mgr
        .create_session(
            &Actor::Human,
            CreateSessionReq {
                host_id: "local".into(),
            },
        )
        .await
        .unwrap();
    let call = |action| {
        mgr.project_git(
            &sid,
            GitRequest {
                path: dir.display().to_string(),
                route: vec![],
                action,
            },
        )
    };
    fs::write(dir.join("large.txt"), "x".repeat(240 * 1024)).unwrap();
    let index = fs::read(dir.join(".git/index")).unwrap();
    let GitResponse::Status {
        files,
        limited,
        skipped,
    } = call(GitAction::Status {}).await.unwrap()
    else {
        panic!()
    };
    assert!(!limited && skipped == 0);
    assert!(files
        .iter()
        .any(|f| f.path == file && f.index == 'M' && f.working == 'M'));
    assert!(files.iter().any(|f| f.path == "untracked" && !f.preview));
    for staged in [true, false] {
        let GitResponse::Diff { text, summary } = call(GitAction::Diff {
            file: file.into(),
            staged,
        })
        .await
        .unwrap() else {
            panic!()
        };
        assert_eq!(summary, None);
        assert!(text.contains(if staged {
            "-base\n+index"
        } else {
            "-index\n+worktree"
        }));
    }
    let GitResponse::Diff { summary, text } = call(GitAction::Diff {
        file: "binary".into(),
        staged: false,
    })
    .await
    .unwrap() else {
        panic!()
    };
    assert_eq!(summary, Some("binary"));
    assert!(text.is_empty());
    for (path, expected) in [("large.txt", "large"), ("untracked", "empty")] {
        let GitResponse::Diff { summary, text } = call(GitAction::Diff {
            file: path.into(),
            staged: false,
        })
        .await
        .unwrap() else {
            panic!()
        };
        assert_eq!(summary, Some(expected));
        assert!(text.is_empty());
    }
    assert_eq!(index, fs::read(dir.join(".git/index")).unwrap());
    git(&["config", "filter.test.clean", "false"]);
    assert!(call(GitAction::Status {}).await.is_err());
    git(&["config", "--unset", "filter.test.clean"]);
    let GitResponse::Trees {
        trees,
        head: current,
    } = call(GitAction::Trees {}).await.unwrap()
    else {
        panic!()
    };
    assert_eq!(trees.len(), 1);
    assert_eq!(current.as_deref(), Some(head.as_str()));
    let target = home.join("Other 乙");
    let create = |base: String| GitAction::Create {
        target: target.display().to_string(),
        branch: "topic/next".to_owned(),
        base,
    };
    assert!(call(create("1".repeat(40))).await.is_err());
    assert!(!target.exists());
    fs::create_dir(&target).unwrap();
    assert!(call(create(head.clone())).await.is_err());
    fs::remove_dir(&target).unwrap();
    assert!(matches!(
        call(create(head.clone())).await.unwrap(),
        GitResponse::Created
    ));
    assert_eq!(fs::read_to_string(target.join(file)).unwrap(), "base\n");
    assert!(!target.join("untracked").exists());
    assert!(call(create(head)).await.is_err());
    assert_eq!(fs::read_to_string(dir.join(file)).unwrap(), "worktree\n");
    let GitResponse::Trees { trees, .. } = call(GitAction::Trees {}).await.unwrap() else {
        panic!()
    };
    assert_eq!(trees.len(), 2);
    assert!(trees.iter().any(|t| t.branch == "topic/next"));
    mgr.close_session(&Actor::Human, sid).await.unwrap();
}
