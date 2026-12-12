use std::collections::BTreeMap;
use std::ffi::CStr;

use remote_protocol::messages::TerminalProfile;

const MAX_ENV_VAL_LEN: usize = 512;

/// Account info resolved from the local passwd database (or safe fallback).
#[derive(Debug, Clone)]
pub struct AccountInfo {
    pub user: String,
    pub home: String,
    pub shell: String,
}

impl AccountInfo {
    pub fn current_user() -> Self {
        // SAFETY: geteuid and getpwuid are standard POSIX calls; we copy out strings immediately.
        unsafe {
            let uid = libc::geteuid();
            let pw = libc::getpwuid(uid);
            if !pw.is_null() {
                let user = cstr_to_string((*pw).pw_name);
                let home = cstr_to_string((*pw).pw_dir);
                let shell = cstr_to_string((*pw).pw_shell);
                if !user.is_empty() && !home.is_empty() && !shell.is_empty() {
                    return Self { user, home, shell };
                }
            }
        }
        Self {
            user: std::env::var("USER").unwrap_or_else(|_| "user".into()),
            home: std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()),
            shell: std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()),
        }
    }
}

unsafe fn cstr_to_string(ptr: *const libc::c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    CStr::from_ptr(ptr).to_string_lossy().into_owned()
}

/// Build the sanitized PTY child environment according to TDD §5:
/// - `HOME`, `USER`, `LOGNAME`, `SHELL` resolved from remote system account.
/// - `TERM`, optional `COLORTERM`, optional `LANG` from validated `TerminalProfile`.
/// - Only whitelisted safe variables (`PATH`, `LANG`, `LC_*`, `TZ`) copied from `source_env`,
///   with strict value length and NUL byte checks.
/// - Strips `LD_*`, `DYLD_*`, `BASH_ENV`, `ENV`, `PROMPT_COMMAND`, `SSH_AUTH_SOCK`,
///   `DISPLAY`, `WAYLAND_DISPLAY`, tokens/passwords, and all unknown variables.
pub fn build_whitelisted_env(
    account: &AccountInfo,
    profile: &TerminalProfile,
    source_env: &[(String, String)],
) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();

    // 1. Whitelisted ambient variables from authenticated bridge environment
    for (k, v) in source_env {
        if !is_safe_value(v) {
            continue;
        }
        if is_whitelisted_key(k) {
            env.insert(k.clone(), v.clone());
        }
    }

    // 2. Authoritative system account fields (never overridden by ambient env)
    env.insert("HOME".into(), account.home.clone());
    env.insert("USER".into(), account.user.clone());
    env.insert("LOGNAME".into(), account.user.clone());
    env.insert("SHELL".into(), account.shell.clone());
    env.entry("PATH".into())
        .or_insert_with(|| "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin".into());

    // 3. Negotiated terminal profile fields
    env.insert("TERM".into(), profile.term.clone());
    if let Some(ct) = &profile.colorterm {
        env.insert("COLORTERM".into(), ct.clone());
    } else {
        env.remove("COLORTERM");
    }
    if let Some(loc) = &profile.locale {
        env.insert("LANG".into(), loc.clone());
    }

    env
}

fn is_whitelisted_key(k: &str) -> bool {
    if matches!(k, "PATH" | "LANG" | "TZ") {
        return true;
    }
    if let Some(suffix) = k.strip_prefix("LC_") {
        return !suffix.is_empty()
            && suffix.len() <= 32
            && suffix.bytes().all(|b| b.is_ascii_uppercase() || b == b'_');
    }
    false
}

fn is_safe_value(v: &str) -> bool {
    !v.is_empty() && v.len() <= MAX_ENV_VAL_LEN && !v.as_bytes().contains(&0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_whitelist_strips_dangerous_and_connection_vars() {
        let acct = AccountInfo {
            user: "alice".into(),
            home: "/home/alice".into(),
            shell: "/bin/bash".into(),
        };
        let profile = TerminalProfile {
            term: "xterm-256color".into(),
            colorterm: Some("truecolor".into()),
            locale: Some("en_US.UTF-8".into()),
        };
        let src = vec![
            ("PATH".into(), "/usr/bin:/bin".into()),
            ("LC_CTYPE".into(), "UTF-8".into()),
            ("LD_PRELOAD".into(), "/evil/lib.so".into()),
            ("DYLD_INSERT_LIBRARIES".into(), "/evil/lib.dylib".into()),
            ("SSH_AUTH_SOCK".into(), "/tmp/stale-agent.sock".into()),
            ("DISPLAY".into(), ":0".into()),
            ("BASH_ENV".into(), "/tmp/pwn.sh".into()),
            ("AWS_SECRET_ACCESS_KEY".into(), "secret".into()),
            ("HOME".into(), "/evil/home".into()),
            ("TZ".into(), "UTC".into()),
        ];

        let built = build_whitelisted_env(&acct, &profile, &src);
        assert_eq!(built.get("HOME").map(String::as_str), Some("/home/alice"));
        assert_eq!(built.get("USER").map(String::as_str), Some("alice"));
        assert_eq!(
            built.get("TERM").map(String::as_str),
            Some("xterm-256color")
        );
        assert_eq!(
            built.get("COLORTERM").map(String::as_str),
            Some("truecolor")
        );
        assert_eq!(built.get("LANG").map(String::as_str), Some("en_US.UTF-8"));
        assert_eq!(built.get("LC_CTYPE").map(String::as_str), Some("UTF-8"));
        assert_eq!(built.get("TZ").map(String::as_str), Some("UTC"));
        assert!(!built.contains_key("LD_PRELOAD"));
        assert!(!built.contains_key("DYLD_INSERT_LIBRARIES"));
        assert!(!built.contains_key("SSH_AUTH_SOCK"));
        assert!(!built.contains_key("DISPLAY"));
        assert!(!built.contains_key("BASH_ENV"));
        assert!(!built.contains_key("AWS_SECRET_ACCESS_KEY"));
    }
}
