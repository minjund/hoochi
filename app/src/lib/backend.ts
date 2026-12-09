// The window's one door to the machine. Inside Tauri it calls the Rust
// commands; in a plain browser (npm run dev) it keeps everything in
// localStorage so the UI can be worked on without the app.

import { invoke, isTauri } from '@tauri-apps/api/core'
import type { HookStat } from './why.ts'
import type { AnswerReach } from './understand.ts'

import {
  emptyAgent,
  splitAgent,
  type Activity,
  type Agent,
  type AgentConfig,
  type ClassicReaches,
  parseReach,
  type Config,
  type Item,
  type Places,
} from './lifecycle'

export type Skill = { name: string; description: string }

export type CodexStatus = {
  installed: boolean
  connected: boolean
  path: string
  /** the moments whose hoochi hook Codex holds no trust for: it skips them without a word */
  untrusted?: string[]
  /** Codex's version, when the window could ask it */
  version?: string | null
}

export type Snapshot = {
  config: Config
  claude: Activity
  codex: Activity
  places: Places
  /** whether Claude Code's classic hooks reach hoochi, chat by chat (sec-default passes them by) */
  classic: ClassicReaches
}

export const EMPTY_ACTIVITY: Activity = { lastEvent: '', lastAt: 0, counts: {}, recent: [] }

const inApp = isTauri()

/** In a browser, `?demo` fills the store with an example and `?panel` starts unfolded. */
export const browserFlags = {
  demo: !inApp && location.search.includes('demo'),
  panel: !inApp && location.search.includes('panel'),
  select: inApp ? null : new URLSearchParams(location.search).get('select'),
  agent: inApp ? null : new URLSearchParams(location.search).get('agent'),
  /** `?chat=codex`: the demo's last chat was typed in Codex, in another terminal */
  chat: inApp ? null : new URLSearchParams(location.search).get('chat'),
  /** `?scope=project|terminal`: open on that tab */
  scope: inApp ? null : new URLSearchParams(location.search).get('scope'),
  /** `?blocked`: the classic hooks never reach hoochi, as on a Team or Enterprise account */
  blocked: !inApp && location.search.includes('blocked'),
}

if (browserFlags.demo) {
  const item = (id: string, event: string, kind: string, extra: object) => ({
    id,
    event,
    kind,
    text: '',
    command: '',
    mode: 'always',
    skill: '',
    tools: '',
    enabled: true,
    once: false,
    ...extra,
  })
  const now = Date.now()
  const place = {
    project: '/Users/me/Projects/shop',
    terminal: 'whitebox:terminal:a1',
    terminalLabel: 'Whitebox a1',
  }
  localStorage.setItem(
    'hoochi.config',
    JSON.stringify({
      version: 2,
      claude: {
        global: [
          item('a', 'UserPromptSubmit', 'text', { text: 'Answer in English, and keep it short.' }),
          item('b', 'PreToolUse', 'text', {
            text: 'Explain any destructive command before running it.',
            tools: 'Bash',
          }),
          item('e', 'SessionEnd', 'command', { command: 'date >> ~/.hoochi/sessions.log' }),
          item('l', 'PostToolUse', 'command', { command: 'npx prettier --write .', tools: 'edit' }),
        ],
        projects: {
          [place.project]: [
            item('c', 'Stop', 'command', { command: 'npm test', mode: 'onFail' }),
            item('d', 'Stop', 'skill', { skill: 'code-review', enabled: false }),
            item('k', 'Stop', 'command', { command: 'pnpm lint' }),
            item('h', 'UserPromptSubmit', 'rules', {
              rules: [
                { when: 'adding a feature or fixing a bug', skill: 'tdd' },
                { when: 'asked for a review', skill: 'code-review' },
              ],
            }),
          ],
        },
        terminals: {
          [place.terminal]: [item('f', 'UserPromptSubmit', 'text', { text: '한국어로 답해 줘.' })],
        },
      },
      codex: {
        global: [item('g', 'Stop', 'command', { command: 'cargo test', mode: 'onFail' })],
        projects: {},
        terminals: {},
      },
    }),
  )
  const other = {
    project: '/Users/me/Projects/blog',
    terminal: 'iterm:w0t1p0',
    terminalLabel: 'iTerm w0t1p0',
  }
  const codexLast = browserFlags.chat === 'codex'
  // `?chat=home`: the last chat was typed in a terminal outside any project folder
  const home = { project: '/Users/me', terminal: 'whitebox:terminal:e5', terminalLabel: 'Whitebox e5' }
  const homeLast = browserFlags.chat === 'home'
  const seen = (ago: number, tools: string[] = []) => ({ at: now - ago, tools })
  const activity = (lastEvent: string, lastChat: object, extra: object = {}) =>
    JSON.stringify({
      ...extra,
      lastEvent,
      lastAt: now + 60_000,
      counts: { SessionStart: 1, UserPromptSubmit: 6, PreToolUse: 23, PostToolUse: 22, Stop: 5 },
      recent: [
        {
          event: 'UserPromptSubmit',
          at: now - 9000,
          kind: 'text',
          label: '한국어로 답해 줘.',
          tool: '',
          scope: 'terminal',
        },
        {
          event: 'Stop',
          at: now - 3 * 3_600_000,
          kind: 'text',
          label: 'Answer in Korean.',
          tool: '',
          scope: 'global',
        },
        { event: 'Stop', at: now - 4000, kind: 'command', label: '$ npm test', tool: '', scope: 'project' },
      ],
      place,
      lastChat,
    })
  localStorage.setItem(
    'hoochi.activity.claude',
    activity(
      'PreToolUse',
      homeLast ? { at: now - 1000, place: home } : { at: codexLast ? now - 60_000 : now - 9000, place },
      {
        runs: {
          f: { runs: 6, fails: 0, last: { at: now - 9000 } },
          c: { runs: 5, fails: 1, last: { at: now - 4000, exit: 1, ms: 8200, out: '1 failing\n  cart › applies the coupon' } },
          k: { runs: 5, fails: 5, last: { at: now - 4000, exit: 127, ms: 12, out: 'sh: pnpm: command not found' } },
          e: { runs: 2, fails: 1, last: { at: now - 3_600_000, exit: 0, ms: 4 }, fail: { at: now - 7_200_000, exit: 1, ms: 3, out: 'sh: ~/.hoochi/sessions.log: Permission denied' } },
        },
        seen: {
          SessionStart: seen(3_600_000),
          UserPromptSubmit: seen(9000),
          PreToolUse: seen(5000, ['Bash', 'Read', 'Edit']),
          PostToolUse: seen(5000, ['Bash', 'Read', 'Edit']),
          Stop: seen(4000),
          SessionEnd: seen(3_600_000),
        },
      },
    ),
  )
  localStorage.setItem(
    'hoochi.activity.codex',
    activity('PreModelRequest', { at: codexLast ? now - 2000 : now - 120_000, place: other }),
  )
  localStorage.setItem(
    'hoochi.classic.claude',
    JSON.stringify({ reach: browserFlags.blocked ? 'blocked' : 'open', at: now }),
  )
  localStorage.setItem(
    'hoochi.places',
    JSON.stringify({
      projects: {
        [place.project]: { lastSeen: now, git: true },
        '/Users/me/Projects/blog': { lastSeen: now - 3600_000, git: true },
        '/Users/me': { lastSeen: now - 1000, git: false },
      },
      terminals: {
        [place.terminal]: { label: 'Whitebox a1', cwd: place.project, agent: 'claude', lastSeen: now },
        'iterm:w0t1p0': {
          label: 'iTerm w0t1p0',
          cwd: '/Users/me/Projects/blog',
          agent: 'codex',
          lastSeen: now - 60_000,
        },
      },
    }),
  )
}

function parseAgent(raw: unknown): AgentConfig {
  if (!raw || typeof raw !== 'object') return emptyAgent()
  const o = raw as Partial<AgentConfig>
  return {
    global: Array.isArray(o.global) ? o.global : [],
    projects: o.projects && typeof o.projects === 'object' ? o.projects : {},
    terminals: o.terminals && typeof o.terminals === 'object' ? o.terminals : {},
  }
}

/** Version 2; a version 1 file becomes Claude's "everywhere" list. Each item comes out as one kind (`splitKinds`). */
export function parseConfig(text: string): Config {
  try {
    const data = JSON.parse(text) as { version?: number; items?: Item[]; claude?: unknown; codex?: unknown }
    if (data.version === 2)
      return {
        version: 2,
        claude: splitAgent(parseAgent(data.claude), 'claude'),
        codex: splitAgent(parseAgent(data.codex), 'codex'),
      }
    return {
      version: 2,
      claude: splitAgent({ ...emptyAgent(), global: Array.isArray(data.items) ? data.items : [] }, 'claude'),
      codex: emptyAgent(),
    }
  } catch {
    return { version: 2, claude: emptyAgent(), codex: emptyAgent() }
  }
}

export function parseActivity(text: string): Activity {
  try {
    const a = JSON.parse(text) as Partial<Activity>
    return {
      lastEvent: typeof a.lastEvent === 'string' ? a.lastEvent : '',
      lastAt: typeof a.lastAt === 'number' ? a.lastAt : 0,
      counts: a.counts && typeof a.counts === 'object' ? a.counts : {},
      recent: Array.isArray(a.recent) ? a.recent : [],
      ...(a.runs && typeof a.runs === 'object' ? { runs: a.runs } : {}),
      ...(a.seen && typeof a.seen === 'object' ? { seen: a.seen } : {}),
      place: a.place,
      lastChat: a.lastChat && typeof a.lastChat.at === 'number' && a.lastChat.place ? a.lastChat : undefined,
    }
  } catch {
    return EMPTY_ACTIVITY
  }
}

function parsePlaces(text: string): Places {
  try {
    const p = JSON.parse(text) as Partial<Places>
    return { projects: p.projects ?? {}, terminals: p.terminals ?? {} }
  } catch {
    return { projects: {}, terminals: {} }
  }
}

type RawSnapshot = {
  config: string
  activityClaude: string
  activityCodex: string
  places: string
  classicClaude: string
}

export async function readState(): Promise<Snapshot> {
  const raw: RawSnapshot = inApp
    ? await invoke('read_state')
    : {
        config: localStorage.getItem('hoochi.config') ?? '{}',
        activityClaude: localStorage.getItem('hoochi.activity.claude') ?? '{}',
        activityCodex: localStorage.getItem('hoochi.activity.codex') ?? '{}',
        places: localStorage.getItem('hoochi.places') ?? '{}',
        classicClaude: localStorage.getItem('hoochi.classic.claude') ?? '{}',
      }
  return {
    config: parseConfig(raw.config),
    claude: parseActivity(raw.activityClaude),
    codex: parseActivity(raw.activityCodex),
    places: parsePlaces(raw.places),
    classic: parseReach(raw.classicClaude),
  }
}

export async function writeConfig(config: Config): Promise<void> {
  const text = `${JSON.stringify(config, null, 2)}\n`
  if (inApp) await invoke('write_config', { text })
  else localStorage.setItem('hoochi.config', text)
}

export async function listSkills(): Promise<Skill[]> {
  if (inApp) return invoke('list_skills')
  return [
    { name: 'code-review', description: 'Review the current diff for correctness bugs' },
    { name: 'simplify', description: 'Review changed code for reuse and simplification' },
  ]
}

/** A Claude Code or Codex chat open in a terminal right now. */
export type Running = {
  agent: 'claude' | 'codex'
  pid: number
  terminal: string
  terminalLabel: string
  cwd: string
  project: string
  /** the folder is in a git project */
  hasProject: boolean
  /** when the chat started (ms) */
  started?: number
  /** Claude Code only: false when hoochi is not running in that chat (opened before it was installed) */
  hoochi?: boolean | null
}

/** A hook set up outside hoochi: in Claude Code's settings, a plugin, or Codex's hooks.json. */
export type ExistingHook = {
  event: string
  matcher: string
  kind: string
  /** who runs it: an app, "skill: <name>", a plugin, a script */
  name: string
  detail: string
  /** "settings" | "project" | "managed" | "plugin:<name>" */
  from: string
  scope: 'global' | 'project'
  id: string
  /** switched off (it stays listed so it can be put back) */
  off: boolean
  /** how it is switched: moved out of a Claude settings file, the whole plugin, or Codex's own switch */
  toggle: 'park' | 'plugin' | 'codex'
  /** for plugin hooks: "name@marketplace" */
  plugin: string
  /** what it runs in full: the command, the address or the prompt */
  body?: string
  /** its time limit in seconds, when it sets one */
  timeout?: number | null
  /** a line about it: the skill's description, or the first comment of its script */
  about?: string
  /** Claude Code does not wait for it, and records none of its runs */
  async?: boolean
  /** the file it is written in (a settings file, a plugin's folder, Codex's hooks.json) */
  file?: string
  /** exactly as written (its command, or empty), and the line Claude Code shows while it runs */
  command?: string
  status?: string
  /** the app that put it there, when that can be told (it runs from the app, or the app serves its address) */
  origin?: { name: string; path: string } | null
}
export type ExistingHooks = Record<'claude' | 'codex', ExistingHook[]>

/** A hook Claude Code ran, as its transcript recorded it (`hook_runs` in app/src-tauri/src/hookruns.rs). */
export type HookRun = {
  at: number
  session: string
  cwd: string
  event: string
  /** what it ran for: the tool ("Bash"), or how the chat started ("clear") */
  on: string
  /** its command as written (or the line it shows while running) */
  command: string
  /** ok · error (ended with another code than 0 or 2) · blocked (ended with 2: it stopped Claude on purpose) · timeout · cancelled · slept (cut far past its limit: the computer slept through it) */
  result: 'ok' | 'error' | 'blocked' | 'timeout' | 'cancelled' | 'slept'
  exit?: number
  ms?: number
  limitMs?: number
  out?: string
  /** the chat's Claude Code version */
  version?: string
}

export type { HookStat } from './why.ts'
/** What Claude Code recorded lately: the runs of the last 3 days, and each hook's last 7 days in numbers. */
export type HookRecords = { runs: HookRun[]; stats: HookStat[] }

export async function hookRuns(): Promise<HookRecords> {
  if (inApp) {
    const got = await invoke<HookRecords | HookRun[]>('hook_runs')
    return Array.isArray(got) ? { runs: got, stats: [] } : got
  }
  if (!browserFlags.demo) return { runs: [], stats: [] }
  const now = Date.now()
  const run = (ago: number, event: string, command: string, extra: Partial<HookRun> = {}): HookRun => ({
    at: now - ago,
    session: 'demo',
    cwd: '/Users/me/Projects/shop',
    event,
    on: '',
    command,
    result: 'ok',
    exit: 0,
    ms: 40,
    ...extra,
  })
  const memory = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/memory.mjs" Stop'
  const notes = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/notes.mjs" SessionStart'
  const pet = 'node "${CLAUDE_PLUGIN_ROOT}/hooks/Desk Pet.mjs" PreToolUse'
  const stat = (event: string, command: string, w: Partial<HookStat>): HookStat => ({
    event, command, runs: 0, ok: 0, fails: 0, timeouts: 0, fails24: 0, chats: 0, allChats: 1,
    days: [0, 0, 0, 0, 0, 0, 0], timed: 0, p50: 0, p90: 0, max: 0, limitMs: null, lastFailAt: null,
    version: '2.1.326', recordsOk: true, ...w,
  })
  const stats = [
    stat('Stop', memory, { runs: 41, ok: 29, fails: 12, fails24: 4, chats: 5, allChats: 9, days: [1, 0, 2, 3, 0, 2, 4], timed: 41, p50: 220, p90: 900, max: 1800, lastFailAt: now - 30_000 }),
    stat('SessionStart', notes, { runs: 18, ok: 15, fails: 3, timeouts: 3, fails24: 1, chats: 3, allChats: 12, days: [0, 1, 0, 0, 1, 0, 1], timed: 15, p50: 2400, p90: 21_000, max: 27_500, limitMs: 30_000, lastFailAt: now - 600_000 }),
    stat('PreToolUse', pet, { runs: 300, ok: 300, allChats: 14, timed: 300, p50: 40, p90: 90, max: 210 }),
  ]
  const runs = [
    run(30_000, 'Stop', memory, {
      result: 'error',
      exit: 1,
      out: 'Error: connect ECONNREFUSED 127.0.0.1:8484',
    }),
    run(40_000, 'PreToolUse', pet, { on: 'Bash' }),
    run(3_600_000, 'Stop', memory),
    run(600_000, 'SessionStart', notes, {
      on: 'startup',
      result: 'timeout',
      exit: undefined,
      ms: 30_020,
      limitMs: 30_000,
    }),
  ]
  return { runs, stats }
}

export async function existingHooks(project: string): Promise<ExistingHooks> {
  if (inApp) return invoke('existing_hooks', { project })
  if (!browserFlags.demo) return { claude: [], codex: [] }
  const hook = (event: string, name: string, from: string, matcher = ''): ExistingHook => ({
    id: `${event}-${name}`,
    off: localStorage.getItem(`hoochi.demo.off.${event}-${name}`) === '1',
    toggle: from.startsWith('plugin:') ? 'plugin' : 'park',
    plugin: from.startsWith('plugin:') ? `${from.slice(7)}@demo` : '',
    event,
    matcher,
    kind: 'command',
    name,
    detail: `${name} hook`,
    body: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${name.replace('skill: ', '')}.mjs" ${event}`,
    command: `node "\${CLAUDE_PLUGIN_ROOT}/hooks/${name.replace('skill: ', '')}.mjs" ${event}`,
    timeout: event === 'SessionStart' ? 30 : null,
    about: name.startsWith('skill:') ? 'Keeps your notes in step at the start of a chat.' : '',
    from,
    scope: from === 'project' ? 'project' : 'global',
    file: from.startsWith('plugin:') ? `~/.claude/plugins/cache/demo/${from.slice(7)}/1.0.0` : '~/.claude/settings.json',
    origin: name === 'Desk Pet' ? { name: 'Desk Pet', path: '/Applications/Desk Pet.app' } : null,
  })
  const inProject = (list: ExistingHook[]) => list.filter(h => project !== '' || h.scope === 'global')
  return {
    claude: inProject([
      hook('SessionStart', 'skill: notes', 'plugin:team-tools', 'startup'),
      hook('UserPromptSubmit', 'skill: helper', 'plugin:helper'),
      hook('PreToolUse', 'Desk Pet', 'settings'),
      hook('PreToolUse', 'termapp', 'settings', 'AskUserQuestion'),
      hook('Stop', 'memory', 'plugin:memory'),
      hook('Stop', 'lint', 'project'),
    ]),
    codex: [hook('Stop', 'ChatBridge', 'settings'), hook('PreToolUse', 'termapp', 'settings')],
  }
}

export async function runningChats(): Promise<Running[]> {
  if (inApp) return invoke('running_chats')
  if (!browserFlags.demo) return []
  const chat = (agent: Running['agent'], id: string, project: string): Running => ({
    agent,
    pid: 1,
    terminal: `whitebox:terminal:${id}`,
    terminalLabel: `Whitebox ${id}`,
    cwd: project,
    project,
    hasProject: project !== '/Users/me',
    started: 1_795_000_000_000,
    hoochi: agent === 'claude' ? true : null,
  })
  return [
    chat('claude', 'a1', '/Users/me/Projects/shop'),
    chat('codex', 'b2', '/Users/me/Projects/shop'),
    // `?unhooked`: one Claude Code chat opened before hoochi was installed
    { ...chat('claude', 'c3', '/Users/me/Projects/notes'), hoochi: !location.search.includes('unhooked') },
    chat('codex', 'd4', '/Users/me/Projects/api'),
    chat('claude', 'e5', '/Users/me'),
  ]
}

/** One row of the /context breakdown. */
export type ContextRow = { name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }

/** What /context shows for one terminal's Claude Code chat: ~/.hoochi/context/<terminal>.json */
export type ContextSnapshot = {
  at: number
  model: string
  used: number
  max: number
  percent: number
  compactAt?: number
  rows: ContextRow[]
  memory: { path: string; tokens: number }[]
  mcp: { server: string; tools: number; tokens: number }[]
  skills?: { count: number; tokens: number }
  skillGroups: SkillGroup[]
  /** every listed skill, biggest first */
  skillList: { name: string; kind: SkillGroup['kind']; plugin?: string; tokens: number }[]
  agents: { name: string; source: string; tokens: number }[]
}

/** Where listed skills come from: a plugin (by name), your own, the project's, built in. */
export type SkillGroup = {
  kind: 'plugin' | 'user' | 'project' | 'builtin' | 'synced' | 'other'
  name: string
  skills: number
  tokens: number
}

function parseContext(v: unknown): ContextSnapshot | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Partial<ContextSnapshot>
  if (typeof o.used !== 'number' || typeof o.max !== 'number' || !Array.isArray(o.rows)) return null
  return {
    at: typeof o.at === 'number' ? o.at : 0,
    model: typeof o.model === 'string' ? o.model : '',
    used: o.used,
    max: o.max,
    percent: typeof o.percent === 'number' ? o.percent : Math.round((o.used / Math.max(o.max, 1)) * 100),
    compactAt: typeof o.compactAt === 'number' ? o.compactAt : undefined,
    rows: o.rows.filter(r => r && typeof r.name === 'string' && typeof r.tokens === 'number'),
    memory: Array.isArray(o.memory) ? o.memory : [],
    mcp: Array.isArray(o.mcp) ? o.mcp : [],
    skills: o.skills,
    skillGroups: Array.isArray(o.skillGroups) ? o.skillGroups : [],
    skillList: Array.isArray(o.skillList) ? o.skillList : [],
    agents: Array.isArray(o.agents) ? o.agents : [],
  }
}

/** /context for a terminal, as its chat last wrote it; null before the plugin wrote any. */
export async function contextUsage(terminal: string): Promise<ContextSnapshot | null> {
  if (inApp) return parseContext(await invoke('context_usage', { terminal }))
  if (!browserFlags.demo) return null
  const used = 61_400
  return {
    at: Date.now() - 3000,
    model: 'claude-opus-5-5',
    used,
    max: 200_000,
    percent: 31,
    compactAt: 167_000,
    rows: [
      { name: 'System prompt', tokens: 3100, kind: 'used' },
      { name: 'System tools', tokens: 14_800, kind: 'used' },
      { name: 'MCP tools', tokens: 6200, kind: 'used' },
      { name: 'Memory files', tokens: 2300, kind: 'used' },
      { name: 'Skills', tokens: 1900, kind: 'used' },
      { name: 'Messages', tokens: 33_100, kind: 'used' },
      { name: 'Free space', tokens: 105_600, kind: 'free' },
      { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
      { name: 'MCP tools (deferred)', tokens: 48_200, kind: 'deferred' },
    ],
    memory: [
      { path: '~/.claude/CLAUDE.md', tokens: 1400 },
      { path: '~/Projects/shop/CLAUDE.md', tokens: 900 },
    ],
    mcp: [
      { server: 'docs', tools: 2, tokens: 3900 },
      { server: 'browser', tools: 6, tokens: 2300 },
      { server: 'tickets', tools: 4, tokens: 1500 },
      { server: 'design', tools: 3, tokens: 900 },
    ],
    // synced from claude.ai: listed to Claude, but not switched from here, so not counted
    skills: { count: 30, tokens: 2600 },
    skillGroups: [
      { kind: 'plugin', name: 'review-kit', skills: 9, tokens: 1100 },
      { kind: 'user', name: '', skills: 6, tokens: 520 },
      { kind: 'builtin', name: '', skills: 3, tokens: 280 },
      { kind: 'synced', name: '', skills: 12, tokens: 700 },
    ],
    agents: [{ name: 'tester', source: 'review-kit', tokens: 300 }],
    skillList: [
      ...Array.from({ length: 9 }, (_, i) => ({
        name: `review-kit:step-${i + 1}`,
        kind: 'plugin' as const,
        plugin: 'review-kit',
        tokens: 160 - i * 10,
      })),
      ...['notes', 'deploy', 'daily', 'draft', 'ideas', 'tidy'].map((name, i) => ({
        name,
        kind: 'user' as const,
        tokens: 120 - i * 10,
      })),
      ...['simplify', 'loop', 'init'].map((name, i) => ({
        name,
        kind: 'builtin' as const,
        tokens: 100 - i * 10,
      })),
    ],
  }
}

/** Skills switched off (skillOverrides "off"), and every plugin with whether it is on. */
export type SkillState = { off: string[]; plugins: { name: string; key: string; on: boolean }[] }

function demoSkillState(): SkillState {
  const off = JSON.parse(localStorage.getItem('hoochi.demo.skillsOff') ?? '[]') as string[]
  const pluginOff = localStorage.getItem('hoochi.demo.pluginOff') === '1'
  return { off, plugins: [{ name: 'review-kit', key: 'review-kit@demo', on: !pluginOff }] }
}

export async function skillState(): Promise<SkillState> {
  if (inApp) return invoke('skill_state')
  return demoSkillState()
}

/** Switches one skill of your own (or a built-in one) off or back on. */
export async function setSkill(name: string, on: boolean): Promise<SkillState> {
  if (inApp) return invoke('set_skill', { name, on })
  const off = new Set(demoSkillState().off)
  if (on) off.delete(name)
  else off.add(name)
  localStorage.setItem('hoochi.demo.skillsOff', JSON.stringify([...off]))
  return demoSkillState()
}

/** Switches a whole plugin off or back on, for its skills. */
export async function setPlugin(key: string, on: boolean): Promise<SkillState> {
  if (inApp) return invoke('set_plugin', { key, on })
  localStorage.setItem('hoochi.demo.pluginOff', on ? '0' : '1')
  return demoSkillState()
}

/** Whether a newer hoochi is out, and what the last update did (told once). */
export type UpdateState = {
  current: string
  latest: string | null
  available: boolean
  updated: { from: string; to: string; plugin: boolean; renamed?: boolean } | null
}

export async function checkUpdate(): Promise<UpdateState> {
  if (inApp) return invoke('check_update')
  // `?update`: the demo has a newer version out; `?updated`: the demo just updated
  const flags = new URLSearchParams(location.search)
  return {
    current: '0.1.11',
    latest: flags.has('update') ? '0.1.12' : '0.1.11',
    available: flags.has('update'),
    updated: flags.has('updated')
      ? { from: '0.1.11', to: '0.1.12', plugin: flags.get('updated') !== 'noplugin' }
      : null,
  }
}

/** Updates the plugin and the window; the window then reopens as the new version. */
export async function applyUpdate(version: string): Promise<{ version: string; plugin: boolean }> {
  if (inApp) return invoke('apply_update', { version })
  await new Promise(r => setTimeout(r, 1200))
  return { version, plugin: true }
}

/** One installed Claude Code plugin, at one scope, and the version its marketplace offers. */
export type PluginInfo = {
  id: string
  name: string
  marketplace: string
  scope: string
  /** the project a project or local install belongs to ('' for user) */
  project: string
  version: string
  /** null when the marketplace does not say (the plugin comes from elsewhere) */
  latest: string | null
  newer: boolean
}

export type PluginStatus = {
  /** when the marketplaces' catalogs were last fetched (ms), 0 never */
  checkedAt: number
  plugins: PluginInfo[]
  /** why the last fetch failed, or null */
  error: string | null
}

/** Claude Code's result line from `claude plugin update --json`. */
export type PluginUpdateResult = {
  /** "ok" or "failed" */
  outcome?: string
  /** with "ok": "up_to_date" when there was nothing newer */
  updateOutcome?: string
  message?: string
  failureCode?: string
  /** a command the marketplace declared, waiting for a yes */
  shownCommand?: { sha256?: string; [k: string]: unknown }
}

/**
 * Installed plugins and what their marketplaces offer. The catalogs are fetched again when
 * `fetch`, or when the last fetch is a day old. In the demo, `review-kit` has a newer version
 * (`?pluginsnew=0` none, `?plugincmd` its update asks about a command first).
 */
export async function pluginStatus(fetch: boolean): Promise<PluginStatus> {
  if (inApp) return invoke('plugin_status', { fetch })
  if (fetch) await new Promise(r => setTimeout(r, 900))
  const flags = new URLSearchParams(location.search)
  const at = Number(localStorage.getItem('hoochi.demo.pluginCheck') ?? '0') || Date.now() - 3 * 3600_000
  if (fetch) localStorage.setItem('hoochi.demo.pluginCheck', String(Date.now()))
  const had = (id: string, v: string) => localStorage.getItem(`hoochi.demo.plugin.${id}`) ?? v
  const row = (name: string, version: string, latest: string | null): PluginInfo => {
    const id = `${name}@demo`
    const now = had(id, version)
    return { id, name, marketplace: 'demo', scope: 'user', project: '', version: now, latest, newer: latest !== null && latest !== now }
  }
  const none = flags.get('pluginsnew') === '0'
  return {
    checkedAt: fetch ? Date.now() : at,
    plugins: [
      row('review-kit', '1.0.0', none ? '1.0.0' : '1.1.0'),
      row('memo', '2.3.0', none ? '2.3.0' : '2.4.1'),
      row('docs-link', '0.4.0', null),
    ],
    error: null,
  }
}

/** Updates one plugin at the scope it is installed at; `accept` is a shown command's sha256. */
export async function updatePlugin(p: PluginInfo, accept = ''): Promise<PluginUpdateResult> {
  if (inApp) return invoke('update_plugin', { id: p.id, scope: p.scope, project: p.project, accept })
  await new Promise(r => setTimeout(r, 1200))
  if (new URLSearchParams(location.search).has('plugincmd') && !accept && p.name === 'review-kit')
    return {
      outcome: 'failed',
      failureCode: 'command_not_accepted',
      message: 'The marketplace declares a command to install this plugin.',
      shownCommand: { command: 'npx -y review-kit-installer@1.1.0', sha256: 'demo-sha' },
    }
  if (p.latest) localStorage.setItem(`hoochi.demo.plugin.${p.id}`, p.latest)
  return { outcome: 'ok', updateOutcome: 'updated', message: `Updated ${p.id} to ${p.latest}` }
}

/** Switches one existing hook off or back on, and returns the fresh list. */
export async function setExistingHook(project: string, id: string, on: boolean): Promise<ExistingHooks> {
  if (inApp) return invoke('set_existing_hook', { project, id, on })
  if (on) localStorage.removeItem(`hoochi.demo.off.${id}`)
  else localStorage.setItem(`hoochi.demo.off.${id}`, '1')
  return existingHooks(project)
}

/** Gives a hook in a Claude settings file a longer time limit (seconds); returns the fresh list. */
export async function setExistingTimeout(project: string, id: string, seconds: number): Promise<ExistingHooks> {
  if (inApp) return invoke('set_existing_timeout', { project, id, seconds })
  return existingHooks(project)
}

export async function codexStatus(): Promise<CodexStatus> {
  if (inApp) return invoke('codex_status')
  return {
    installed: true,
    connected: localStorage.getItem('hoochi.codex') === 'on',
    path: '~/.codex/hooks.json',
  }
}

export async function codexConnect(): Promise<CodexStatus> {
  if (inApp) return invoke('codex_connect')
  localStorage.setItem('hoochi.codex', 'on')
  return codexStatus()
}

export async function codexDisconnect(): Promise<CodexStatus> {
  if (inApp) return invoke('codex_disconnect')
  localStorage.removeItem('hoochi.codex')
  return codexStatus()
}

export async function setExpanded(expanded: boolean): Promise<void> {
  if (inApp) await invoke('set_expanded', { expanded })
}

export async function startDrag(): Promise<void> {
  if (inApp) await invoke('start_drag')
}

/** The bubble's right-click menu (native): hide to the menu bar, or quit. */
export async function bubbleMenu(hide: string, quit: string): Promise<void> {
  if (inApp) await invoke('bubble_menu', { hide, quit })
}

export async function hideWindow(): Promise<void> {
  if (inApp) await invoke('hide_window')
}

export async function quitApp(): Promise<void> {
  if (inApp) await invoke('quit')
}

/** Asks this computer's Claude Code or Codex once for an answer in `schema`'s shape (see
 * understand.ts). It fails with "not-logged-in" when that AI is not signed in, "no-claude" /
 * "no-codex" when it is not installed. In the browser there is neither, and the ready-made rules
 * answer. */
export async function askAI(agent: Agent, system: string, schema: string, text: string, model: string): Promise<unknown> {
  if (inApp) return invoke(agent === 'codex' ? 'ask_codex' : 'ask_claude', { system, schema, text, model })
  throw new Error(agent === 'codex' ? 'no-codex' : 'no-claude')
}

/** Which AI can answer the chat. In the browser: unknown, or both signed out with `&signedout`. */
export async function answerers(): Promise<AnswerReach | undefined> {
  if (inApp) return invoke<AnswerReach>('answerers')
  if (!location.search.includes('signedout')) return undefined
  return { claude: { installed: true, loggedIn: false }, codex: { installed: true, loggedIn: false } }
}

/** Opens a Terminal window that signs Claude Code or Codex in. */
export async function openLogin(agent: Agent): Promise<void> {
  if (inApp) await invoke('open_login', { agent })
}

export const newId = () => Math.random().toString(36).slice(2, 10)
