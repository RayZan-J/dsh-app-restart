/**
 * Browser half of the app-restart bundle.
 *
 * One 28px icon button in the Session header's utility cluster, beside the
 * shipped reminder entry: the same round target the other header icon buttons
 * use, so nothing in the header shifts when it loads.
 *
 * A restart ends the page, so the press is two steps: the first press arms the
 * button for a few seconds (it turns red and names what the next press does),
 * and only the second press posts to the Host. Ctrl+Alt+Shift+R arms it the same
 * way, so a mistaken chord costs nothing. The button is not a general-purpose
 * reload: it exists because the tray menu in the bottom-right corner of the
 * screen was the only way to relaunch the shell.
 *
 * Hand-written in the lazy-CJS bundle protocol (window.__ModuleLoader__.load
 * with a factory returning cordis-plugin exports): no build step and no imports
 * from Harness Client packages beyond the shared React.
 */
window.__ModuleLoader__.load({
  id: 'dsh-app-restart',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Client locale namespace owned by this bundle. */
    const NS = 'app-restart'
    /** Host route that schedules the relaunch. */
    const ENDPOINT = '/app-restart/restart'
    /** Header the page must send; a cross-origin form cannot set it without a preflight. */
    const GUARD_HEADER = 'x-app-restart'
    /** How long the armed state waits for the confirming press. */
    const ARM_WINDOW_MS = 4000
    /** How long a failure stays on screen. */
    const FAILURE_MS = 9000

    const DICTS = {
      en: {
        'button.label': 'Restart the app',
        'button.armed': 'Press again to restart',
        'button.working': 'Restarting…',
        'button.failed': 'Restart failed',
        'shortcut.hint': 'Ctrl+Alt+Shift+R',
      },
      zh: {
        'button.label': '重启应用',
        'button.armed': '再点一次重启',
        'button.working': '正在重启…',
        'button.failed': '重启失败',
        'shortcut.hint': 'Ctrl+Alt+Shift+R',
      },
    }

    const CSS = `
.dqr-button {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 28px;
  min-width: 28px;
  padding: 0;
  border: 0;
  border-radius: 14px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}
@media (hover: hover) {
  .dqr-button:hover {
    background: var(--dsw-alias-bg-layer-2);
    color: var(--dsw-alias-label-primary);
  }
}
.dqr-button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 2px;
}
.dqr-button:disabled {
  cursor: progress;
}
.dqr-button[data-phase='armed'] {
  padding: 0 10px 0 7px;
  background: var(--dsw-alias-state-error-primary);
  color: #ffffff;
}
.dqr-button[data-phase='armed']:hover {
  background: var(--dsw-alias-state-error-primary);
  color: #ffffff;
}
.dqr-button[data-phase='working'] {
  padding: 0 10px 0 7px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
.dqr-button[data-phase='error'] {
  padding: 0 10px 0 7px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-state-error-primary);
}
.dqr-text {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
}
`

    /** Owning Client context, kept for locale lookups made during render. */
    let hostContext = null
    /** Bound translate function, dropped whenever the locale changes. */
    let translateFn = null

    /**
     * Read one localized line.
     * @param key - dictionary key.
     * @returns the active locale's text, or the built-in Chinese default.
     */
    function words(key) {
      try {
        if (translateFn === null && hostContext !== null) {
          translateFn = hostContext.locale.bind(NS)
        }
        if (translateFn !== null) return translateFn(key)
      } catch {
        translateFn = null
      }
      return (DICTS.zh[key] === undefined ? key : DICTS.zh[key])
    }

    /** The restart glyph: a clockwise arrow, drawn in the button's current color. */
    function RestartGlyph() {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: 16,
        height: 16,
        'aria-hidden': true,
        focusable: 'false',
        style: { flex: 'none', display: 'block' },
      }, h('path', {
        d: 'M13.4 8A5.4 5.4 0 1 1 8 2.6',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
      }), h('path', {
        d: 'M8 0.6 11.1 2.6 8 4.6Z',
        fill: 'currentColor',
      }))
    }

    /**
     * The header entry: icon while idle, a named pill while armed or working.
     * @returns the button.
     */
    function RestartButton() {
      const [phase, setPhase] = React.useState('idle')
      const [note, setNote] = React.useState(null)
      // The Host explains a refusal in `detail`; it is too long for the pill, so
      // it rides on the button's tooltip instead of being thrown away.
      const [reason, setReason] = React.useState(null)
      const [, bumpLocale] = React.useState(0)
      const phaseRef = React.useRef('idle')
      const timerRef = React.useRef(null)

      const moveTo = (next) => {
        phaseRef.current = next
        setPhase(next)
      }

      const clearTimer = () => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }

      React.useEffect(() => clearTimer, [])

      // Locale changes are rare, but a pill that keeps the previous language is
      // worse than one extra render.
      React.useEffect(() => {
        if (hostContext === null || hostContext.locale === undefined) return undefined
        if (typeof hostContext.locale.subscribe !== 'function') return undefined
        return hostContext.locale.subscribe(() => {
          translateFn = null
          bumpLocale((count) => count + 1)
        })
      }, [])

      /**
       * Show one line and let it expire.
       * @param text - what to show.
       * @param milliseconds - how long before the button returns to idle.
       * @param next - phase to enter now.
       */
      const flash = (text, milliseconds, next) => {
        clearTimer()
        setNote(text)
        moveTo(next)
        timerRef.current = setTimeout(() => {
          timerRef.current = null
          setNote(null)
          setReason(null)
          moveTo('idle')
        }, milliseconds)
      }

      const submit = async () => {
        clearTimer()
        setNote(null)
        moveTo('working')
        try {
          const response = await fetch(ENDPOINT, {
            method: 'POST',
            cache: 'no-store',
            credentials: 'same-origin',
            headers: { [GUARD_HEADER]: '1' },
          })
          let payload = null
          try {
            payload = await response.json()
          } catch {
            payload = null
          }
          if (response.ok !== true || payload === null || payload.ok !== true) {
            const code = payload !== null && typeof payload.error === 'string'
              ? payload.error
              : `HTTP ${response.status}`
            const explanation = payload !== null && typeof payload.detail === 'string' ? payload.detail : ''
            const refusal = new Error(code)
            refusal.detail = explanation
            throw refusal
          }
          // The Host is stopping now. Keep the working state until the page goes away.
        } catch (error) {
          const code = error instanceof Error ? error.message : String(error)
          const explanation = error instanceof Error && typeof error.detail === 'string' ? error.detail : ''
          setReason(explanation.length > 0 ? `${code} - ${explanation}` : null)
          flash(`${words('button.failed')}: ${code}`, FAILURE_MS, 'error')
        }
      }

      const press = () => {
        if (phaseRef.current === 'working') return
        if (phaseRef.current !== 'armed') {
          flash(words('button.armed'), ARM_WINDOW_MS, 'armed')
          return
        }
        void submit()
      }

      const pressRef = React.useRef(press)
      pressRef.current = press

      React.useEffect(() => {
        const onKeyDown = (event) => {
          if (event.ctrlKey !== true || event.altKey !== true || event.shiftKey !== true) return
          if (typeof event.key !== 'string' || event.key.toLowerCase() !== 'r') return
          event.preventDefault()
          event.stopPropagation()
          pressRef.current()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [])

      const label = phase === 'armed'
        ? words('button.armed')
        : phase === 'working'
          ? words('button.working')
          : phase === 'error'
            ? words('button.failed')
            : words('button.label')
      const detail = phase === 'idle' ? null : (note === null ? label : note)

      return h(React.Fragment, null,
        h('style', {
          key: 'css',
          dangerouslySetInnerHTML: { __html: CSS },
        }),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dqr-button',
          'data-phase': phase,
          title: reason === null ? `${label} (${words('shortcut.hint')})` : reason,
          'aria-label': label,
          disabled: phase === 'working',
          onClick: press,
        },
          h(RestartGlyph),
          detail === null ? null : h('span', { className: 'dqr-text' }, detail),
        ),
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        hostContext = ctx
        translateFn = null
        for (const locale of Object.keys(DICTS)) {
          ctx.effect(() => ctx.locale.register(NS, locale, DICTS[locale]))
        }
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'app-restart',
          order: 30,
          label: () => words('button.label'),
        }, RestartButton))
      },
    }
  },
})
