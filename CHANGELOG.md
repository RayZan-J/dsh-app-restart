# Changelog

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
