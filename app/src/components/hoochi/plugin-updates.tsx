import { useEffect, useReducer, useRef } from 'react'

import { updatePlugin, type PluginInfo, type PluginStatus, type PluginUpdateResult } from '../../lib/backend'
import type { Lang } from '../../lib/i18n'
import { pluginFlow, type PluginFlow } from '../../lib/machines'
import { PLUGIN_UI } from '../../lib/plugin-words'
import { Button } from '../ui/button'

/** The words of a command the marketplace declared (its sha256 left out). */
function commandWords(shown: NonNullable<PluginUpdateResult['shownCommand']>): string {
  if (typeof shown.command === 'string') return shown.command
  const rest = Object.entries(shown).filter(([k]) => k !== 'sha256')
  const words = rest.map(([, v]) => v).filter((v): v is string => typeof v === 'string')
  return words.length > 0 ? words.join('\n') : JSON.stringify(Object.fromEntries(rest), null, 2)
}

/** A plugin row's key: one plugin can be installed at more than one scope. */
const pluginKey = (p: PluginInfo) => `${p.id}|${p.scope}|${p.project}`

/**
 * Claude Code plugins with a newer version in their marketplace (pluginFlow in machines.ts):
 * one update at a time, "update all" queues the rest, and a command the marketplace declared is
 * shown and runs only on a second press.
 */
export function PluginUpdates({
  lang,
  status,
  ago,
  onCheck,
  onChanged,
}: {
  lang: Lang
  /** null until first read */
  status: PluginStatus | null
  ago(ms: number): string
  /** fetch the marketplaces again and read the plugins */
  onCheck(): Promise<void>
  /** read the plugins again after an update */
  onChanged(): void
}) {
  const p = PLUGIN_UI[lang]
  const [flow, dispatch] = useReducer(pluginFlow, { step: 'idle', done: {} } as PluginFlow)
  const plugins = status?.plugins ?? []
  const byKey = new Map(plugins.map(x => [pluginKey(x), x]))
  // One run per (plugin, accepted command), even when React runs the effect twice.
  const started = useRef('')
  const changed = useRef(onChanged)
  changed.current = onChanged

  const updatingKey = flow.step === 'updating' ? `${flow.id}:${flow.accept}` : ''
  useEffect(() => {
    if (flow.step !== 'updating' || started.current === updatingKey) return
    started.current = updatingKey
    const { id, accept } = flow
    const plugin = byKey.get(id)
    if (!plugin) {
      dispatch({ type: 'result', id, ok: false, message: 'not installed' })
      return
    }
    void updatePlugin(plugin, accept)
      .then(r => {
        const sha = r.shownCommand?.sha256
        if (r.outcome === 'failed' && r.shownCommand && typeof sha === 'string' && sha !== accept) {
          dispatch({ type: 'ask', id, command: commandWords(r.shownCommand), sha })
          return
        }
        const ok = r.outcome !== 'failed'
        dispatch({ type: 'result', id, ok, message: r.message ?? r.failureCode ?? '' })
        if (ok) changed.current()
      })
      .catch((e: unknown) => dispatch({ type: 'result', id, ok: false, message: String(e) }))
    // byKey is read once per run; the run starts only when the plugin or the accepted command changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatingKey])
  // Each new run of the same plugin starts over (a second try after a failure).
  useEffect(() => {
    if (flow.step === 'idle') started.current = ''
  }, [flow.step])

  const check = () => {
    if (flow.step !== 'idle') return
    dispatch({ type: 'check' })
    void onCheck().finally(() => dispatch({ type: 'checked' }))
  }

  const fresh = plugins.filter(x => x.newer)
  // Rows: the ones with a newer version, and the ones updated (or tried) this time.
  const rows = plugins.filter(x => x.newer || flow.done[pluginKey(x)] !== undefined)
  const unknown = [...new Set(plugins.filter(x => x.latest === null).map(x => x.name))]
  const busy = flow.step !== 'idle'
  const anyUpdated = Object.values(flow.done).some(d => d.ok)
  const queued = flow.step === 'updating' || flow.step === 'asking' ? flow.queue : []

  const side = (x: PluginInfo) => {
    const k = pluginKey(x)
    const done = flow.done[k]
    // Asking: the box under the row is the way on.
    if (flow.step === 'asking' && flow.id === k) return null
    if (flow.step === 'updating' && flow.id === k) return <span className="hw-rl-state" data-s="idle">{p.updating}</span>
    if (queued.includes(k)) return <span className="hw-rl-state" data-s="idle">{p.waiting}</span>
    if (done?.ok && !x.newer) return <span className="hw-rl-state" data-s="in">✓ {p.updated}</span>
    return (
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => dispatch({ type: 'update', ids: [k] })}>
        {p.update}
      </Button>
    )
  }

  return (
    <section className="hw-plug" aria-label={p.title} data-step={flow.step}>
      <div className="hw-plug-head">
        <div>
          <b>{p.title}</b>
          <small>
            {status === null
              ? p.checking
              : fresh.length > 0
                ? p.newCount(fresh.length)
                : p.allCurrent(plugins.filter(x => x.latest !== null).length)}{' '}
            · {status && status.checkedAt > 0 ? p.checked(ago(Date.now() - status.checkedAt)) : p.neverChecked}
          </small>
        </div>
        <Button size="sm" variant="ghost" loading={flow.step === 'checking'} disabled={busy && flow.step !== 'checking'} onClick={check}>
          {flow.step === 'checking' ? p.checking : p.checkNow}
        </Button>
        {fresh.length > 1 && (
          <Button size="sm" disabled={busy} onClick={() => dispatch({ type: 'update', ids: fresh.map(pluginKey) })}>
            {p.updateAll(fresh.length)}
          </Button>
        )}
      </div>
      <p className="hw-plug-hint">{p.hint}</p>
      {status?.error && <p className="hw-plug-note" data-bad>{status.error === 'no-claude' ? p.noClaude : p.fetchFailed(status.error)}</p>}

      {rows.length > 0 && (
        <ul className="hw-rl-rows">
          {rows.map(x => {
            const k = pluginKey(x)
            const done = flow.done[k]
            const asking = flow.step === 'asking' && flow.id === k ? flow : null
            return (
              <li key={k} className="hw-rl-row">
                <div className="hw-rl-main">
                  <span className="hw-rl-what">{x.name}</span>
                  <div className="hw-rl-meta">
                    <span>{x.marketplace}</span>
                    <span className="hw-plug-ver">
                      {x.newer ? `${x.version} → ${x.latest}` : x.version}
                    </span>
                    {p.scope(x.scope, x.project) && <span className="hw-rl-tag">{p.scope(x.scope, x.project)}</span>}
                    {done && !done.ok && (
                      <span className="hw-rl-state" data-s={done.skipped ? 'idle' : 'bad'}>
                        {done.skipped ? p.skipped : `✕ ${p.failed}`}
                      </span>
                    )}
                  </div>
                  {done && !done.ok && done.message && <p className="hw-plug-why">{done.message}</p>}
                  {/* Updated, yet the marketplace still offers more: what Claude Code said (often "already at the latest"). */}
                  {done?.ok && x.newer && done.message && <p className="hw-plug-hint">{done.message}</p>}
                  {asking && (
                    <div className="hw-plug-ask" role="alertdialog" aria-label={p.askTitle(x.name)}>
                      <p>{p.askTitle(x.name)}</p>
                      <pre>{asking.command}</pre>
                      <p className="hw-plug-hint">{p.askHint}</p>
                      <div>
                        <Button size="sm" variant="ghost" onClick={() => dispatch({ type: 'skip' })}>
                          {p.askNo}
                        </Button>
                        <Button size="sm" variant="destructive" onClick={() => dispatch({ type: 'accept' })}>
                          {p.askYes}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
                <div className="hw-rl-side">{side(x)}</div>
              </li>
            )
          })}
        </ul>
      )}
      {anyUpdated && <p className="hw-plug-note">{p.reload}</p>}
      {unknown.length > 0 && <p className="hw-plug-hint">{p.unknown(unknown.join(', '))}</p>}
    </section>
  )
}
