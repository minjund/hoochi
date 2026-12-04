//! Turns a sentence the person types into a rule, by asking an AI installed on this computer
//! once: Claude Code (`claude -p`) or Codex (`codex exec`). The window builds the instructions
//! and the answer's shape and picks which one answers; this only runs it, with no tools, MCP
//! servers, settings or hooks (hoochi's own included) and no saved session. The answer comes
//! back as the JSON the shape describes.
//!
//! An AI that is not signed in fails with "not-logged-in", one not installed with "no-claude" /
//! "no-codex", so the window can ask the other one or say how to sign in. `status` says which
//! of the two can answer before anything is asked, and `open_login` opens a Terminal window that
//! signs one in.

use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

use serde_json::{json, Value};

use crate::{codex::codex_exe, update::claude};

const LIMIT: Duration = Duration::from_secs(90);

/// The arguments for one structured answer from Claude Code. The sentence goes in on stdin,
/// never as an argument.
pub fn args(system: &str, schema: &str, model: &str) -> Vec<String> {
    [
        "-p",
        "--model",
        model,
        "--output-format",
        "json",
        "--json-schema",
        schema,
        "--system-prompt",
        system,
        "--tools",
        "",
        "--strict-mcp-config",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--disable-slash-commands",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// The arguments for one structured answer from Codex: no user config (so no MCP servers), no
/// hooks, nothing written, read-only. The instructions and the sentence go in on stdin.
/// `model` "" is Codex's own default.
pub fn codex_args(schema_file: &str, out_file: &str, model: &str) -> Vec<String> {
    let mut a: Vec<String> = [
        "exec",
        "--ephemeral",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ignore-rules",
        "--disable",
        "hooks",
        "--sandbox",
        "read-only",
        "-c",
        "model_reasoning_effort=\"low\"",
        "--output-schema",
        schema_file,
        "-o",
        out_file,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    if !model.is_empty() {
        a.extend(["--model".to_string(), model.to_string()]);
    }
    a.push("-".into());
    a
}

/// Whether what an AI printed when it failed says it is not signed in.
pub fn logged_out(said: &str) -> bool {
    let s = said.to_lowercase();
    ["not logged in", "/login", "codex login", "please log in", "please login", "invalid api key", "unauthorized", "401", "token expired", "oauth token"]
        .iter()
        .any(|w| s.contains(w))
}

/// The structured answer in `claude -p --output-format json`'s reply.
pub fn answer_of(reply: &str) -> Result<Value, String> {
    let v: Value = serde_json::from_str(reply.trim()).map_err(|_| "claude gave no JSON".to_string())?;
    if v.get("is_error").and_then(Value::as_bool) == Some(true) {
        let why = v.get("result").and_then(Value::as_str).unwrap_or("claude failed");
        return Err(if logged_out(why) { "not-logged-in".into() } else { why.to_string() });
    }
    v.get("structured_output")
        .cloned()
        .filter(|s| s.is_object())
        .ok_or_else(|| "claude gave no answer in the shape asked".to_string())
}

/// Runs `exe args` with `input` on stdin in the temp folder; kills it past `limit`.
fn run(exe: &Path, args: &[String], input: &str, limit: Duration) -> Result<Output, String> {
    let mut child = Command::new(exe)
        .args(args)
        .current_dir(std::env::temp_dir())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        // A program that exits without reading closes the pipe: what it printed says why.
        let _ = stdin.write_all(input.as_bytes());
    }
    let started = Instant::now();
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if started.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timeout".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
    child.wait_with_output().map_err(|e| e.to_string())
}

/// Asks Claude Code once and waits (at most 90 s).
pub fn ask(system: &str, schema: &str, text: &str, model: &str) -> Result<Value, String> {
    let exe = claude().ok_or("no-claude")?;
    let out = run(Path::new(&exe), &args(system, schema, model), text, LIMIT)?;
    let reply = String::from_utf8_lossy(&out.stdout);
    match answer_of(&reply) {
        Err(e) if e == "claude gave no JSON" && logged_out(&String::from_utf8_lossy(&out.stderr)) => Err("not-logged-in".into()),
        r => r,
    }
}

/// What Codex is given on stdin: the instructions, then the sentence.
pub fn codex_input(system: &str, text: &str) -> String {
    format!("{system}\n\nAnswer only in the given JSON shape. Do not run commands or read files.\n\nThe person said:\n{text}")
}

/// Asks Codex once and waits (at most 90 s).
pub fn ask_codex(system: &str, schema: &str, text: &str, model: &str) -> Result<Value, String> {
    let exe = codex_exe().ok_or("no-codex")?;
    let dir = std::env::temp_dir().join(format!("hoochi-ask-{}-{}", std::process::id(), now_nanos()));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let schema_file = dir.join("schema.json");
    let out_file = dir.join("answer.json");
    fs::write(&schema_file, schema).map_err(|e| e.to_string())?;
    let result = run(
        &exe,
        &codex_args(&schema_file.to_string_lossy(), &out_file.to_string_lossy(), model),
        &codex_input(system, text),
        LIMIT,
    )
    .and_then(|out| {
        let answer = fs::read_to_string(&out_file).unwrap_or_default();
        match serde_json::from_str::<Value>(answer.trim()) {
            Ok(v) if v.is_object() => Ok(v),
            _ => {
                let said = format!("{}\n{}", String::from_utf8_lossy(&out.stderr), String::from_utf8_lossy(&out.stdout));
                if logged_out(&said) {
                    Err("not-logged-in".to_string())
                } else {
                    Err("codex gave no answer in the shape asked".to_string())
                }
            }
        }
    });
    let _ = fs::remove_dir_all(&dir);
    result
}

fn now_nanos() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)
}

/// Whether `claude auth status` says it is signed in.
pub fn claude_signed_in(out: &Output) -> bool {
    let printed = String::from_utf8_lossy(&out.stdout);
    match serde_json::from_str::<Value>(printed.trim()).ok().and_then(|v| v.get("loggedIn").and_then(Value::as_bool)) {
        Some(b) => b,
        None => out.status.success() && !logged_out(&printed),
    }
}

/// Whether `codex login status` says it is signed in.
pub fn codex_signed_in(out: &Output) -> bool {
    let printed = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    out.status.success() && !logged_out(&printed)
}

/// Which AI can answer: each one installed or not, and signed in or not. Both are asked at once.
pub fn status() -> Value {
    let quick = Duration::from_secs(10);
    let c = thread::spawn(move || {
        claude().map(|exe| run(Path::new(&exe), &["auth".into(), "status".into()], "", quick).map(|o| claude_signed_in(&o)).unwrap_or(false))
    });
    let x = thread::spawn(move || codex_exe().map(|exe| run(&exe, &["login".into(), "status".into()], "", quick).map(|o| codex_signed_in(&o)).unwrap_or(false)));
    let one = |r: Option<bool>| json!({ "installed": r.is_some(), "loggedIn": r.unwrap_or(false) });
    json!({
        "claude": one(c.join().unwrap_or(None)),
        "codex": one(x.join().unwrap_or(None)),
    })
}

/// The script a Terminal window runs to sign one AI in.
pub fn login_script(exe: &str, agent: &str) -> String {
    let how = if agent == "codex" { "login" } else { "auth login" };
    format!("#!/bin/zsh -l\nclear\n'{}' {how}\n", exe.replace('\'', "'\\''"))
}

/// Opens a Terminal window that signs `agent` ("claude" or "codex") in.
pub fn open_login(agent: &str, dir: &Path) -> Result<(), String> {
    let exe = match agent {
        "codex" => codex_exe().map(|p| p.to_string_lossy().to_string()).ok_or("no-codex")?,
        _ => claude().ok_or("no-claude")?,
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("login-{}.command", if agent == "codex" { "codex" } else { "claude" }));
    fs::write(&file, login_script(&exe, agent)).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).map_err(|e| e.to_string())?;
    }
    Command::new("open").arg(&file).status().map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sentence_never_becomes_an_argument() {
        let a = args("sys", "{}", "sonnet");
        assert_eq!(a[0], "-p");
        assert!(a.contains(&"--setting-sources".to_string()), "no plugins, so no hooks run in it");
        assert!(a.contains(&"--strict-mcp-config".to_string()));
        assert_eq!(a.iter().filter(|x| x.as_str() == "sys").count(), 1);
    }

    #[test]
    fn codex_runs_with_no_config_no_hooks_and_reads_stdin() {
        let a = codex_args("/t/s.json", "/t/a.json", "");
        assert_eq!(a[0], "exec");
        for w in ["--ignore-user-config", "--ephemeral", "read-only", "/t/s.json", "/t/a.json"] {
            assert!(a.contains(&w.to_string()), "{w}");
        }
        assert!(a.windows(2).any(|w| w[0] == "--disable" && w[1] == "hooks"));
        assert!(!a.contains(&"--model".to_string()), "its own default model");
        assert_eq!(a.last().unwrap(), "-");
        let m = codex_args("s", "o", "gpt-x");
        assert!(m.windows(2).any(|w| w[0] == "--model" && w[1] == "gpt-x"));
        assert!(codex_input("SYS", "hello").starts_with("SYS") && codex_input("SYS", "hello").ends_with("hello"));
    }

    #[test]
    fn reads_the_structured_answer() {
        let ok = r#"{"type":"result","is_error":false,"result":"…","structured_output":{"event":"Stop"}}"#;
        assert_eq!(answer_of(ok).unwrap()["event"], "Stop");
        let failed = r#"{"type":"result","is_error":true,"result":"Not logged in · Please run /login"}"#;
        assert_eq!(answer_of(failed).unwrap_err(), "not-logged-in");
        let other = r#"{"type":"result","is_error":true,"result":"Overloaded"}"#;
        assert_eq!(answer_of(other).unwrap_err(), "Overloaded");
        assert!(answer_of("not json").is_err());
        assert!(answer_of(r#"{"is_error":false,"result":"x"}"#).is_err());
    }

    #[test]
    fn knows_a_signed_out_ai_by_what_it_says() {
        assert!(logged_out("Not logged in. Run codex login"));
        assert!(logged_out("Invalid API key · Please run /login"));
        assert!(logged_out("unexpected status 401 Unauthorized"));
        assert!(!logged_out("Overloaded"));
        assert!(!logged_out("Logged in using ChatGPT"));
    }

    /// Asks this computer's Codex and Claude Code for real: `cargo test -- --ignored asks_for_real`.
    #[test]
    #[ignore]
    fn asks_for_real() {
        let schema = r#"{"type":"object","properties":{"event":{"type":"string","enum":["Stop","SessionStart"]}},"required":["event"],"additionalProperties":false}"#;
        let sys = "Pick the hook moment for the wish.";
        let wish = "테스트가 통과하기 전엔 끝났다고 하지 마";
        assert_eq!(ask_codex(sys, schema, wish, "").unwrap()["event"], "Stop");
        assert_eq!(ask(sys, schema, wish, "haiku").unwrap()["event"], "Stop");
        let s = status();
        assert_eq!(s["claude"]["loggedIn"], true);
        assert_eq!(s["codex"]["loggedIn"], true);
    }

    #[test]
    fn the_login_script_quotes_the_program() {
        let s = login_script("/a b/it's/claude", "claude");
        assert!(s.starts_with("#!/bin/zsh -l\n"));
        assert!(s.contains("'/a b/it'\\''s/claude' auth login"));
        assert!(login_script("/x/codex", "codex").contains("'/x/codex' login"));
    }
}
