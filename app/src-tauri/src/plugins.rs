//! Claude Code plugins that have a newer version in their marketplace, and updating them.
//!
//! A plugin brings its hooks, skills and MCP servers together, so updating the plugin updates
//! them all. `status` reads what is installed (`~/.claude/plugins/installed_plugins.json`)
//! against each marketplace's catalog on this computer; the catalogs are fetched again
//! (`claude plugin marketplace update`) once a day, or when asked. `update` runs
//! `claude plugin update <id> --scope <scope> --json` at the scope the plugin is installed at
//! (user = every project), never with `-y`: when the marketplace declares a command to run,
//! Claude Code refuses and reports it (`shownCommand`), the window shows it, and only a second
//! press runs it again with `--accept-command <sha256>`.
//!
//! hoochi's own plugin is left out: the window updates it together with itself.

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};

use crate::update::{claude, newer};

/// How long the fetched catalogs count as fresh.
const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// Fetching every marketplace (git) or updating one plugin: at most this long.
const LIMIT: Duration = Duration::from_secs(180);
/// Updated with the window, not here.
const OWN: [&str; 2] = ["hoochi@hoochi", "hookwich@hookwich"];

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn read_json(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str(t.trim_start_matches('\u{feff}')).ok())
        .unwrap_or(Value::Null)
}

/// A version made of numbers only ("1.2.10"), which `newer` can compare.
fn numbered(v: &str) -> bool {
    !v.is_empty() && v.split('.').all(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
}

/// The version a marketplace offers for one plugin: its own plugin.json when the catalog points
/// at a folder inside the marketplace, else the catalog's `version`. None when the plugin comes
/// from elsewhere (a URL, another repository) and the catalog does not say.
pub fn offered(marketplace: &Path, catalog: &Value, name: &str) -> Option<String> {
    let entry = catalog.get("plugins")?.as_array()?.iter().find(|p| p.get("name").and_then(Value::as_str) == Some(name))?;
    if let Some(src) = entry.get("source").and_then(Value::as_str) {
        let manifest = read_json(&marketplace.join(src).join(".claude-plugin/plugin.json"));
        if let Some(v) = manifest.get("version").and_then(Value::as_str) {
            return Some(v.to_string());
        }
    }
    entry.get("version").and_then(Value::as_str).map(str::to_string)
}

/// Every installed plugin (one row per scope it is installed at) with the version its
/// marketplace offers, from a `~/.claude/plugins` folder.
pub fn list_from(plugins: &Path) -> Vec<Value> {
    let installed = read_json(&plugins.join("installed_plugins.json"));
    let known = read_json(&plugins.join("known_marketplaces.json"));
    let Some(all) = installed.get("plugins").and_then(Value::as_object) else { return vec![] };
    let mut rows = vec![];
    for (id, entries) in all {
        if OWN.contains(&id.as_str()) {
            continue;
        }
        let Some((name, market)) = id.split_once('@') else { continue };
        let Some(place) = known.get(market).and_then(|m| m.get("installLocation")).and_then(Value::as_str) else { continue };
        let place = PathBuf::from(place);
        let catalog = read_json(&place.join(".claude-plugin/marketplace.json"));
        let latest = offered(&place, &catalog, name);
        for e in entries.as_array().into_iter().flatten() {
            let version = e.get("version").and_then(Value::as_str).unwrap_or("").to_string();
            let newer = match &latest {
                Some(l) => numbered(l) && numbered(&version) && newer(l, &version),
                None => false,
            };
            rows.push(json!({
                "id": id,
                "name": name,
                "marketplace": market,
                "scope": e.get("scope").and_then(Value::as_str).unwrap_or("user"),
                "project": e.get("projectPath").and_then(Value::as_str).unwrap_or(""),
                "version": version,
                "latest": latest,
                "newer": newer,
            }));
        }
    }
    rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    rows
}

fn claude_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".claude")
}

fn check_file() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_default()).join(".hoochi/plugin-check.json")
}

/// Runs `exe args` in `dir` with nothing on stdin (so Claude Code asks nothing); kills it past
/// the limit. What it printed on stdout, and whether it ended well.
fn run(exe: &str, args: &[&str], dir: &Path) -> Result<(bool, String, String), String> {
    let mut child = Command::new(exe)
        .args(args)
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let started = Instant::now();
    loop {
        if child.try_wait().map_err(|e| e.to_string())?.is_some() {
            break;
        }
        if started.elapsed() > LIMIT {
            let _ = child.kill();
            let _ = child.wait();
            return Err("timeout".into());
        }
        thread::sleep(Duration::from_millis(100));
    }
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    Ok((
        out.status.success(),
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    ))
}

/// The installed plugins and what their marketplaces offer. The catalogs are fetched again
/// first when `fetch` is set or the last fetch is a day old; a fetch that fails keeps the
/// catalogs already here and says so (`error`).
pub fn status(fetch: bool) -> Value {
    let file = check_file();
    let last = read_json(&file);
    let mut checked = last.get("at").and_then(Value::as_u64).unwrap_or(0);
    let mut error = Value::Null;
    if fetch || now_ms().saturating_sub(checked) >= DAY_MS {
        match claude() {
            None => error = json!("no-claude"),
            Some(exe) => match run(&exe, &["plugin", "marketplace", "update"], &std::env::temp_dir()) {
                Ok((true, _, _)) => {
                    checked = now_ms();
                    let _ = fs::write(&file, json!({ "at": checked }).to_string());
                }
                Ok((false, out, err)) => error = json!(first_line(&err).or_else(|| first_line(&out)).unwrap_or_default()),
                Err(e) => error = json!(e),
            },
        }
    }
    json!({ "checkedAt": checked, "plugins": list_from(&claude_dir().join("plugins")), "error": error })
}

fn first_line(s: &str) -> Option<String> {
    s.lines().map(str::trim).find(|l| !l.is_empty()).map(str::to_string)
}

/// The last JSON object a `--json` run printed on stdout.
pub fn result_of(stdout: &str) -> Option<Value> {
    stdout.lines().rev().find_map(|l| serde_json::from_str::<Value>(l.trim()).ok().filter(Value::is_object))
}

/// Updates one plugin at the scope it is installed at. `accept` is the sha256 of the command the
/// marketplace declared, once the person has seen it. The reply is Claude Code's own result
/// line (`outcome`, `message`, and `shownCommand` when a command waits for a yes).
pub fn update(id: &str, scope: &str, project: &str, accept: &str) -> Result<Value, String> {
    let exe = claude().ok_or("no-claude")?;
    let mut args = vec!["plugin", "update", id, "--scope", scope, "--json"];
    if !accept.is_empty() {
        args.extend(["--accept-command", accept]);
    }
    // A project or local install is found from the project's folder.
    let dir = if project.is_empty() { std::env::temp_dir() } else { PathBuf::from(project) };
    let (ok, out, err) = run(&exe, &args, &dir)?;
    match result_of(&out) {
        Some(r) => Ok(r),
        None if ok => Ok(json!({ "outcome": "ok", "message": first_line(&out).unwrap_or_default() })),
        None => Err(first_line(&err).or_else(|| first_line(&out)).unwrap_or_else(|| "claude plugin update failed".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, v: Value) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, v.to_string()).unwrap();
    }

    #[test]
    fn finds_what_a_marketplace_offers_newer() {
        let root = std::env::temp_dir().join(format!("hoochi-plugins-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let plugins = root.join("plugins");
        let market = root.join("markets/team");
        write(
            &plugins.join("installed_plugins.json"),
            json!({ "version": 2, "plugins": {
                "kit@team": [{ "scope": "user", "version": "1.2.9" }, { "scope": "project", "projectPath": "/p", "version": "1.3.0" }],
                "same@team": [{ "scope": "user", "version": "2.0.0" }],
                "far@team": [{ "scope": "user", "version": "0.1.0" }],
                "odd@team": [{ "scope": "user", "version": "unknown" }],
                "hoochi@hoochi": [{ "scope": "user", "version": "0.1.0" }],
                "lost@gone": [{ "scope": "user", "version": "1.0.0" }]
            }}),
        );
        write(&plugins.join("known_marketplaces.json"), json!({ "team": { "installLocation": market.to_string_lossy() } }));
        write(
            &market.join(".claude-plugin/marketplace.json"),
            json!({ "plugins": [
                { "name": "kit", "source": "./plugins/kit", "version": "1.0.0" },
                { "name": "same", "version": "2.0.0" },
                { "name": "far", "source": { "source": "url", "url": "https://example.com/far.git" } },
                { "name": "odd", "version": "3.0.0" }
            ]}),
        );
        // The plugin's own manifest wins over the catalog's (stale) version.
        write(&market.join("plugins/kit/.claude-plugin/plugin.json"), json!({ "name": "kit", "version": "1.3.0" }));

        let rows = list_from(&plugins);
        let row = |id: &str, scope: &str| rows.iter().find(|r| r["id"] == id && r["scope"] == scope).cloned().unwrap();
        assert_eq!(row("kit@team", "user")["latest"], "1.3.0");
        assert_eq!(row("kit@team", "user")["newer"], true);
        assert_eq!(row("kit@team", "project")["newer"], false);
        assert_eq!(row("kit@team", "project")["project"], "/p");
        assert_eq!(row("same@team", "user")["newer"], false);
        assert_eq!(row("far@team", "user")["latest"], Value::Null);
        assert_eq!(row("odd@team", "user")["newer"], false);
        assert!(rows.iter().all(|r| r["id"] != "hoochi@hoochi" && r["id"] != "lost@gone"));
        let _ = fs::remove_dir_all(&root);
    }

    /// This computer's plugins, without fetching: `cargo test live_plugins -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_plugins() {
        for r in list_from(&claude_dir().join("plugins")) {
            println!("{r}");
        }
    }

    /// Fetches this computer's marketplaces once: `cargo test live_fetch -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_fetch() {
        let s = status(true);
        println!("checkedAt={} error={}", s["checkedAt"], s["error"]);
        for r in s["plugins"].as_array().unwrap().iter().filter(|r| r["newer"] == true) {
            println!("newer: {r}");
        }
    }

    #[test]
    fn reads_the_result_line() {
        let out = "Updating…\n{\"command\":\"update\",\"outcome\":\"failed\",\"failureCode\":\"not_found\"}\n";
        assert_eq!(result_of(out).unwrap()["failureCode"], "not_found");
        assert!(result_of("✔ done").is_none());
    }
}
