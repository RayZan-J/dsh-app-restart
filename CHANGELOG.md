# Changelog

## 0.1.2 — 2026-12-02

Answers the market review note that this route took no DSH admission check.

- **The route now runs DSH's own admission gate.** `POST /app-restart/restart`
  calls `connection.requestRejection({ headers })` before it does anything a
  restart would notice: the Host/Origin fences (which refuse DNS rebinding and
  cross-site callers) plus the signed browser credential this Host issued. A
  request without that credential is answered 401/403 with
  `error: not-admitted`; nothing is scheduled.
- The Desktop shell still works: its protocol proxy forwards the page's request
  with the Host cookie attached and no Origin, which is exactly a request this
  gate admits. The `x-app-restart` header and the loopback/origin comparison are
  kept as defence in depth.
- `engines.dsh` is now `>=0.2.2-rc.5`, the release that exposes
  `connection.requestRejection`; older Hosts no longer claim this bundle.

## 0.1.1 — 2026-12-01

Fixes the button never reaching the app.

- **The press was refused as cross-origin in the desktop window.** The shell
  serves the page from `dsh-app://app` and its request proxy deletes `Origin`
  before forwarding to this listener, so a press from the app arrived with no
  origin and the strict equality test rejected it (`cross-origin-restart`). An
  absent origin is now accepted, `dsh-app://app` is accepted, and an origin that
  is present still has to name this Host (the loopback spellings count as one).
- **The helper never ran.** It was spawned with `detached: true`, which makes
  Node pass `DETACHED_PROCESS`; a console image started without a console exits
  at once without executing its script. It is now launched through
  `cmd /c start`, which gives it a console and a parent chain of its own.
- **A spaced image path was split by the launcher.** The helper takes no
  arguments any more; the Host writes `restart.json` beside it and the script
  reads that. `D:\depseek\DeepSeek Harness.exe` has a space in its last segment.
- The image path is compared with one slash spelling, and the close request goes
  to the oldest process carrying the image rather than to a parent id that may
  name an intermediate process.
- **The relaunched app started in Electron's run-as-node mode.** The helper
  inherits the Host's environment, which carries `ELECTRON_RUN_AS_NODE=1`, so the
  image it started opened no window and exited within a second. The helper now
  clears that variable before launching.
- The helper reports "back" only once several processes carry the image, logs the
  pid `Start-Process` returned, and says so explicitly when the launched process
  exits without opening a window.
- A refusal now shows the Host's explanation in the button tooltip instead of
  only the error code.

## 0.1.0 — 2026-11-30

First public release.

- Adds a restart button to the Session header's utility cluster, beside the
  shipped reminder entry: 28px round icon while idle, a named pill while it
  waits for the confirming press.
- Two-step press: the first press arms the button for four seconds and turns it
  red, the second press restarts. `Ctrl+Alt+Shift+R` arms it the same way, so a
  mistaken chord costs nothing.
- Reproduces what the tray menu does, from outside the Electron shell: a
  detached PowerShell helper asks the app to close, stops whatever is left of the
  same image, then starts it again. The helper is its own process group because
  the restart ends the process that spawned it.
- Refuses a press that does not come from the Host's own origin, and reports
  `not-the-desktop-app` when the page is served by a plain `dsh web` Host.
- Logs every step to `$DSH_HOME/app-restart/restart.log`.
