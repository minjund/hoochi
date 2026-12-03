#!/usr/bin/env python3
"""hoochi's smoke test: real chats, before a release.

The unit tests run the plugin and the window against a fake engine, so they cannot catch what only
a real Claude Code or Codex does (a hook the engine skips, an option it will not set, a module it
will not load). This opens one real chat in each, with this checkout's plugin and window binary,
and checks what came of it:

- Claude Code: an interactive chat in a pseudo-terminal (`claude --plugin-dir plugin`), three
  prompts, then the engine's debug log, the chat's transcript and what hoochi wrote.
- Codex: `codex exec` with hooks.json pointing at the built window binary (`hoochi hook codex`).

Both run against a hoochi folder of their own (HOOCHI_HOME, a temporary folder), so your rules,
records and window are left alone. Claude Code runs without your user settings and plugins, and
Codex with its own CODEX_HOME, so the smoke chats are not synced anywhere by other hooks. Each
prompt costs a short answer from each AI.

    python3 -I scripts/smoke.py [--only claude|codex] [--app path/to/Hoochi.app] [--keep]

Exit 0 when every check passed. The temporary folder is kept when one failed (or with --keep).
"""

from __future__ import annotations

import argparse
import fcntl
import glob
import hashlib
import json
import os
import platform
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
import tomllib

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOME = os.path.expanduser('~')
TURN_TIMEOUT = 180

# Words a rule puts in at UserPromptSubmit; the answer naming them shows they reached the model.
CLAUDE_WORD = 'PELICAN-42'
CODEX_WORD = 'OTTER-17'


def item(id_: str, event: str, kind: str, body: str, tools: str = '') -> dict:
    return {
        'id': id_, 'event': event, 'kind': kind,
        'text': body if kind == 'text' else '', 'command': body if kind == 'command' else '',
        'mode': 'always', 'skill': '', 'tools': tools, 'enabled': True, 'once': False,
    }


CLAUDE_RULES = [
    item('smoke-start', 'SessionStart', 'command', 'true'),
    item('smoke-words', 'UserPromptSubmit', 'text', f'hoochi smoke test: the smoke word is {CLAUDE_WORD}.'),
    item('smoke-pre', 'PreToolUse', 'command', 'true', 'Bash'),
    item('smoke-post', 'PostToolUse', 'command', 'true', 'Bash'),
    item('smoke-stop', 'Stop', 'command', 'true'),
    # A moment only the classic hooks serve: hoochi sets classicMoments and reloads for it.
    item('smoke-batch', 'PostToolBatch', 'command', 'true'),
]
CODEX_RULES = [
    item('smoke-start', 'SessionStart', 'command', 'true'),
    item('smoke-words', 'UserPromptSubmit', 'text', f'hoochi smoke test: the codex smoke word is {CODEX_WORD}.'),
    item('smoke-pre', 'PreToolUse', 'command', 'true'),
    item('smoke-post', 'PostToolUse', 'command', 'true'),
    item('smoke-stop', 'Stop', 'command', 'true'),
]
CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']


class Report:
    def __init__(self) -> None:
        self.rows: list[tuple[str, str, str]] = []

    def check(self, part: str, ok: bool, what: str) -> bool:
        self.rows.append((part, 'ok' if ok else 'FAIL', what))
        return ok

    def note(self, part: str, what: str) -> None:
        self.rows.append((part, 'note', what))

    @property
    def failed(self) -> bool:
        return any(r[1] == 'FAIL' for r in self.rows)

    def show(self) -> None:
        for part, mark, what in self.rows:
            print(f'  [{mark:>4}] {part:<6} {what}')


def real_binary(name: str, fallbacks: list[str]) -> str | None:
    """The AI's own program, not a wrapper (Whitebox puts one first on PATH)."""
    for d in os.environ.get('PATH', '').split(os.pathsep):
        p = os.path.join(d, name)
        if os.access(p, os.X_OK) and '/.whitebox/' not in p:
            return p
    return next((p for p in fallbacks if os.access(p, os.X_OK)), None)


def built_app(given: str | None) -> str | None:
    if given:
        return given
    arch = 'aarch64-apple-darwin' if platform.machine() == 'arm64' else 'x86_64-apple-darwin'
    target = os.path.join(REPO, 'app', 'src-tauri', 'target')
    for t in (arch, ''):
        p = os.path.join(target, t, 'release', 'bundle', 'macos', 'Hoochi.app')
        if os.path.isdir(p):
            return p
    return None


def plugin_version() -> str:
    with open(os.path.join(REPO, 'plugin', '.claude-plugin', 'plugin.json')) as f:
        return json.load(f)['version']


def app_version(app: str) -> str:
    r = subprocess.run(['/usr/bin/plutil', '-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
                        os.path.join(app, 'Contents', 'Info.plist')], capture_output=True, text=True)
    return r.stdout.strip()


def seed(home: str) -> None:
    os.makedirs(os.path.join(home, '.hoochi'))
    empty = {'global': [], 'projects': {}, 'terminals': {}}
    config = {'version': 2, 'claude': {**empty, 'global': CLAUDE_RULES}, 'codex': {**empty, 'global': CODEX_RULES}}
    with open(os.path.join(home, '.hoochi', 'config.json'), 'w') as f:
        json.dump(config, f, indent=2)


def read_json(path: str) -> dict:
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def check_activity(r: Report, part: str, path: str, events: list[str], rules: list[dict]) -> None:
    a = read_json(path)
    seen = a.get('seen', {})
    missing = [e for e in events if e not in seen]
    r.check(part, not missing, 'moments came to hoochi: ' + (', '.join(events) if not missing else 'missing ' + ', '.join(missing)))
    runs = a.get('runs', {})
    for rule in rules:
        if rule['kind'] != 'command' or rule['event'] not in events:
            continue
        got = runs.get(rule['id'])
        if got is None:
            r.check(part, False, f"{rule['event']} command never ran ({rule['id']})")
        else:
            r.check(part, got.get('fails', 0) == 0, f"{rule['event']} command ran {got.get('runs')}x, {got.get('fails', 0)} failed")


# --- Claude Code ---------------------------------------------------------------------------------

ANSI = re.compile(rb'\x1b\[[0-9;?<>=]*[A-Za-z~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>]')


class Pty:
    def __init__(self, argv: list[str], env: dict, cwd: str) -> None:
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            os.chdir(cwd)
            os.execve(argv[0], argv, env)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', 50, 160, 0, 0))
        self.out = b''

    def pump(self, seconds: float) -> None:
        end = time.time() + seconds
        while time.time() < end:
            ready, _, _ = select.select([self.fd], [], [], 0.2)
            if ready:
                try:
                    self.out += os.read(self.fd, 65536)
                except OSError:
                    return

    def type(self, text: str) -> None:
        os.write(self.fd, text.encode())
        self.pump(0.8)
        os.write(self.fd, b'\r')

    def screen(self) -> str:
        return ANSI.sub(b'', self.out).decode('utf8', 'replace')

    # Claude Code's own onboarding dialogs (not hoochi's): they take the keys a prompt is typed with.
    DIALOGS = ('Teach auto mode about your environment?', 'You already have auto-mode entries')

    def dismiss(self) -> None:
        """Press Esc on a Claude Code onboarding dialog that came up since the last look."""
        seen = getattr(self, 'seen', 0)
        text = ANSI.sub(b'', self.out[seen:]).decode('utf8', 'replace').replace(' ', '')
        self.seen = len(self.out)
        if any(d.replace(' ', '') in text for d in self.DIALOGS):
            os.write(self.fd, b'\x1b')
            self.pump(1)

    def stop(self) -> None:
        try:
            os.write(self.fd, b'/exit\r')
            self.pump(4)
        except OSError:
            pass
        try:
            os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        try:
            os.waitpid(self.pid, 0)
        except ChildProcessError:
            pass


def project_dir(cwd: str) -> str:
    return os.path.join(HOME, '.claude', 'projects', re.sub(r'[^A-Za-z0-9]', '-', cwd))


def records(path: str) -> list[dict]:
    out = []
    try:
        with open(path) as f:
            for line in f:
                try:
                    out.append(json.loads(line))
                except ValueError:
                    pass
    except OSError:
        pass
    return out


def prompts_in(recs: list[dict]) -> list[str]:
    """What was typed, in order (not tool results, not notices hoochi or the engine sent)."""
    return [m['content'] for d in recs if d.get('type') == 'user'
            and isinstance((m := d.get('message') or {}).get('content'), str)
            and not m['content'].startswith(('<task-notification>', 'The hoochi plugin sent a message'))]


def answers(recs: list[dict]) -> list[str]:
    """For each typed prompt answered, its answer's text: an answer spans several records (its
    thinking and its text can each end with end_turn), so they are joined until the next prompt."""
    out: list[str] = []
    text, done = '', False
    for d in recs:
        m = d.get('message') or {}
        if d.get('type') == 'user' and isinstance(m.get('content'), str) and not m['content'].startswith('<task-notification>'):
            if done:
                out.append(text)
            text, done = '', False
        if d.get('type') != 'assistant':
            continue
        text += ''.join(b.get('text', '') for b in m.get('content', []) if isinstance(b, dict) and b.get('type') == 'text')
        if m.get('stop_reason') == 'end_turn':
            done = True
    if done:
        out.append(text)
    return out


def wait_for(pred, seconds: float, p: Pty) -> bool:
    end = time.time() + seconds
    while time.time() < end:
        if pred():
            return True
        p.pump(1)
        p.dismiss()
    return pred()


def settings_options() -> dict | None:
    return read_json(os.path.join(HOME, '.claude', 'settings.json')).get('pluginConfigs', {}).get('hoochi@inline')


def put_back_options(before: dict | None) -> None:
    """`$.config.set` writes the --plugin-dir copy's option into your user settings: undo that."""
    path = os.path.join(HOME, '.claude', 'settings.json')
    d = read_json(path)
    configs = d.get('pluginConfigs')
    if not isinstance(configs, dict) or configs.get('hoochi@inline') == before:
        return
    if before is None:
        configs.pop('hoochi@inline', None)
    else:
        configs['hoochi@inline'] = before
    with open(path, 'w') as f:
        f.write(json.dumps(d, indent=2, ensure_ascii=False) + '\n')


def claude(r: Report, tmp: str) -> None:
    exe = real_binary('claude', [os.path.join(HOME, '.local', 'bin', 'claude')])
    if not r.check('claude', exe is not None, 'claude found'):
        return
    version = subprocess.run([exe, '--version'], capture_output=True, text=True).stdout.strip()
    r.note('claude', version)
    debug = os.path.join(tmp, 'claude-debug.log')
    # A chat of its own: none of this chat's markers (they turn transcripts off).
    env = {k: v for k, v in os.environ.items() if not k.startswith(('CLAUDE_CODE_', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT'))}
    env['HOOCHI_HOME'] = tmp
    argv = [exe, '--plugin-dir', os.path.join(REPO, 'plugin'),
            # your plugins and settings hooks stay out: nothing else syncs or reacts to this chat
            '--setting-sources', 'project,local',
            '--allowedTools', 'Bash(echo:*)',
            '--debug-file', debug]
    before = settings_options()
    started = time.time()
    p = Pty(argv, env, REPO)
    try:
        loaded = wait_for(lambda: 'hooks module hoochi@inline loaded' in open(debug, errors='replace').read()
                          if os.path.exists(debug) else False, 60, p)
        if not r.check('claude', loaded, 'the plugin loaded'):
            r.note('claude', p.screen()[-600:])
            return
        p.pump(8)  # chat start: hoochi may set classicMoments and reload once

        def transcript() -> str | None:
            files = [f for f in glob.glob(os.path.join(project_dir(REPO), '*.jsonl')) if os.path.getmtime(f) >= started]
            return max(files, key=os.path.getmtime) if files else None

        prompts = [
            'Run `echo hoochi-smoke` with the Bash tool, then reply with the single word DONE.',
            'What is the smoke word? Reply with only that word.',
            'Reply with only: OK',
        ]
        for i, text in enumerate(prompts, 1):
            p.type(text)
            # A prompt typed while the chat handles a notice can be lost: type it once more.
            if not wait_for(lambda: (t := transcript()) is not None and text in prompts_in(records(t)), 20, p):
                p.type(text)
            done = wait_for(lambda: (t := transcript()) is not None and len(answers(records(t))) >= i, TURN_TIMEOUT, p)
            if not r.check('claude', done, f'prompt {i} answered'):
                r.note('claude', p.screen()[-800:])
                return
            p.pump(4)  # its Stop hooks and the writes after it
        path = transcript()
    finally:
        p.stop()
        put_back_options(before)

    recs = records(path)
    said = answers(recs)
    r.check('claude', CLAUDE_WORD in said[1], f'words put in at UserPromptSubmit reached the model ({said[1].strip()[:40]!r})')
    used_bash = any(b.get('type') == 'tool_use' and b.get('name') == 'Bash'
                    for d in recs if d.get('type') == 'assistant'
                    for b in (d.get('message') or {}).get('content', []) if isinstance(b, dict))
    r.check('claude', used_bash, 'the Bash tool ran')
    pushed = [d for d in recs if d.get('type') == 'user' and str((d.get('message') or {}).get('content', '')).startswith('The hoochi plugin sent a message')]
    r.check('claude', not pushed, 'hoochi never made Claude answer again' + ('' if not pushed else f' ({len(pushed)} times)'))

    log = open(debug, errors='replace').read()
    bad = [ln for ln in log.splitlines() if 'hoochi' in ln and re.search(
        r'hook (was )?skipped|hook failed|threw|did not load|failed to load|refused|timed out|overran|\[ERROR\]', ln)
        and 'was skipped' not in ln]
    r.check('claude', not bad, 'no hoochi hook failed or was refused' + ('' if not bad else ': ' + bad[0][:200]))
    calls = [ln for ln in log.splitlines() if re.search(r'\$\.\w+\.\w+ \(hoochi\).* failed', ln)
             and not re.search(r'\$\.fs\.(read|exists|stat|list)', ln)]
    r.check('claude', not calls, 'no engine call of hoochi failed' + ('' if not calls else ': ' + calls[0][:200]))
    skipped = [ln for ln in log.splitlines() if 'hoochi' in ln and 'was skipped' in ln]
    if skipped:
        r.note('claude', f'{len(skipped)} "hook was skipped" lines (sec-default passes classic hooks by here)')
    seated = re.search(r'\$ built for ([^\n]*)', log)
    r.note('claude', 'sec-default seated' if seated and 'sec-default' in seated.group(1) else 'no sec-default in this chat')

    check_activity(r, 'claude', os.path.join(tmp, '.hoochi', 'activity-claude.json'),
                   ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'], CLAUDE_RULES)
    session = os.path.basename(path)[:-len('.jsonl')]
    reach = read_json(os.path.join(tmp, '.hoochi', 'classic-claude.json')).get('chats', {}).get(session)
    if r.check('claude', reach is not None, 'this chat wrote whether the classic hooks reach it'):
        r.note('claude', f"classic hooks: {reach.get('reach')} (build {reach.get('version')})")
        if reach.get('reach') == 'open':
            check_activity(r, 'claude', os.path.join(tmp, '.hoochi', 'activity-claude.json'), ['PostToolBatch'], CLAUDE_RULES)
    r.check('claude', settings_options() == before, 'your user settings were left as they were')

    others = [d for d in recs if (d.get('attachment') or {}).get('type', '').endswith('error')]
    if others:
        r.note('claude', f'{len(others)} hook errors from other hooks in the chat (not hoochi)')
    # the smoke chat is not one of yours: it goes with the rest, into the temporary folder
    shutil.move(path, os.path.join(tmp, 'claude-transcript.jsonl'))


# --- Codex ---------------------------------------------------------------------------------------

def codex_config(dest: str) -> None:
    """Your model, and hooks on: nothing else of your Codex setup."""
    try:
        with open(os.path.join(HOME, '.codex', 'config.toml'), 'rb') as f:
            mine = tomllib.load(f)
    except (OSError, tomllib.TOMLDecodeError):
        mine = {}
    # A model this Codex cannot use (the Codex app may set a newer one) fails every chat before
    # anything of hoochi's is checked, so it takes the first one this Codex lists instead.
    try:
        with open(os.path.join(HOME, '.codex', 'models_cache.json'), 'rb') as f:
            usable = [m.get('slug') for m in json.load(f).get('models', []) if m.get('visibility') == 'list']
    except (OSError, ValueError, AttributeError):
        usable = []
    if usable and 'model_provider' not in mine and mine.get('model') not in usable:
        mine = {**mine, 'model': usable[0]}
    lines = [f'{k} = {json.dumps(mine[k])}' for k in ('model', 'model_provider', 'model_reasoning_effort')
             if isinstance(mine.get(k), str)]
    provider = mine.get('model_provider')
    if isinstance(provider, str) and provider in mine.get('model_providers', {}):
        lines.append(f'\n[model_providers.{provider}]')
        lines += [f'{k} = {json.dumps(v)}' for k, v in mine['model_providers'][provider].items()
                  if isinstance(v, (str, int, bool))]
    lines += ['', '[features]', 'hooks = true', '']
    with open(os.path.join(dest, 'config.toml'), 'w') as f:
        f.write('\n'.join(lines))


def digest(path: str) -> str:
    try:
        with open(path, 'rb') as f:
            return hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return ''


def codex(r: Report, tmp: str, app: str) -> None:
    exe = real_binary('codex', ['/usr/local/bin/codex', '/opt/homebrew/bin/codex'])
    if not r.check('codex', exe is not None, 'codex found'):
        return
    r.note('codex', subprocess.run([exe, '--version'], capture_output=True, text=True).stdout.strip())
    hook = os.path.join(app, 'Contents', 'MacOS', 'hoochi')
    if not r.check('codex', os.access(hook, os.X_OK), f'window binary at {hook}'):
        return
    home = os.path.join(tmp, 'codex')
    os.makedirs(home)
    codex_config(home)
    # The login is yours: linked, so a token Codex renews lands in your own file.
    auth = os.path.join(HOME, '.codex', 'auth.json')
    auth_before = digest(auth)
    os.symlink(auth, os.path.join(home, 'auth.json'))
    q = lambda s: "'" + s.replace("'", "'\\''") + "'"
    # the limits the window's own connect writes (Codex allows SessionEnd 3 s)
    hooks = {e: [{'hooks': [{'type': 'command', 'command': f'HOME={q(tmp)} {q(hook)} hook codex {e}',
                             'timeout': 3 if e in ('SessionEnd', 'Interrupt') else 60}]}]
             for e in CODEX_EVENTS}
    with open(os.path.join(home, 'hooks.json'), 'w') as f:
        json.dump({'hooks': hooks}, f, indent=2)
    last = os.path.join(tmp, 'codex-last.txt')
    env = dict(os.environ, CODEX_HOME=home)
    argv = [exe, 'exec', '--dangerously-bypass-hook-trust', '--skip-git-repo-check', '-C', REPO,
            '--output-last-message', last,
            'Run `echo hoochi-smoke` in the shell, then reply with only the codex smoke word.']
    try:
        done = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=TURN_TIMEOUT * 2, stdin=subprocess.DEVNULL)
    except subprocess.TimeoutExpired:
        r.check('codex', False, 'codex exec finished')
        return
    finally:
        link = os.path.join(home, 'auth.json')
        if not os.path.islink(link) and os.path.exists(link) and digest(auth) == auth_before:
            shutil.copy2(link, auth)  # Codex wrote the renewed login beside the link
    with open(os.path.join(tmp, 'codex-stderr.log'), 'w') as f:
        f.write(done.stderr)
    if not r.check('codex', done.returncode == 0, f'codex exec exited {done.returncode}'):
        r.note('codex', done.stderr.strip()[-600:])
        return
    reply = open(last).read().strip() if os.path.exists(last) else ''
    r.check('codex', CODEX_WORD in reply, f'words put in at UserPromptSubmit reached the model ({reply[:40]!r})')
    hook_trouble = [ln for ln in done.stderr.splitlines() if re.search(r'hook', ln, re.I) and re.search(r'fail|error|timed out', ln, re.I)]
    r.check('codex', not hook_trouble, 'Codex reported no hook trouble' + ('' if not hook_trouble else ': ' + hook_trouble[0][:200]))
    kept = done.stderr.count('hook: Stop Blocked')
    r.check('codex', kept == 0, 'hoochi never made Codex go on after it stopped' + ('' if not kept else f' ({kept} times)'))
    check_activity(r, 'codex', os.path.join(tmp, '.hoochi', 'activity-codex.json'),
                   ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'], CODEX_RULES)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--only', choices=['claude', 'codex'])
    ap.add_argument('--app', help='the built Hoochi.app (default: the release build for this Mac)')
    ap.add_argument('--keep', action='store_true', help='keep the temporary folder')
    a = ap.parse_args()

    r = Report()
    app = built_app(a.app)
    want = plugin_version()
    if a.only != 'claude':
        if not r.check('window', app is not None, 'a built Hoochi.app (run `npx tauri build` first)'):
            app = None
        elif not r.check('window', app_version(app) == want, f'its version {app_version(app)} is the plugin\'s {want}'):
            app = None
    tmp = tempfile.mkdtemp(prefix='hoochi-smoke-')
    seed(tmp)
    if a.only != 'codex':
        claude(r, tmp)
    if a.only != 'claude' and app is not None:
        codex(r, tmp, app)

    print(f'hoochi {want} smoke test')
    r.show()
    if r.failed or a.keep:
        print(f'kept: {tmp}')
    else:
        shutil.rmtree(tmp, ignore_errors=True)
    print('FAILED' if r.failed else 'passed')
    return 1 if r.failed else 0


if __name__ == '__main__':
    sys.exit(main())
