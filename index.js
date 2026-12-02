/**
 * Host half of the app-restart bundle.
 *
 * Restarting the Desktop app is the Electron shell's job: the tray menu quits and
 * relaunches "DeepSeek Harness.exe". A plugin runs inside the shell's Node host,
 * so it cannot call `app.relaunch()`; the only parent channel the shell reads is
 * a `shutdown` request, and no restart verb exists there. This module therefore
 * reproduces exactly what the tray item does, from the outside:
 *
 *   1. answer the page's POST, so the button can show "restarting" first;
 *   2. hand a detachable PowerShell helper the shell's process id and image path;
 *   3. that helper waits, asks the shell to close, stops whatever remains of the
 *      same image, and starts the image again.
 *
 * The helper must outlive this process, which rules out a plain `spawn`: Node's
 * `detached: true` sets DETACHED_PROCESS on Windows, and a console program
 * started without a console exits immediately without running its script. It is
 * therefore launched through `cmd /c start`, which gives it a console of its own
 * and leaves it outside this process tree (`taskkill /T` would take it down with
 * us). Everything it needs is written under `$DSH_HOME/app-restart`, including a
 * log that survives the restart and explains what happened.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'

export const inject = ['webServer', 'connection']

/** Exact route the page posts to. */
const ENDPOINT = '/app-restart/restart'
/** Header the page must send; a cross-origin form cannot set it without a preflight. */
const GUARD_HEADER = 'x-app-restart'
/** Directory name the helper and its log live in, under the harness home. */
const HELPER_DIRECTORY = 'app-restart'

/**
 * Restart helper. Written in ASCII only: Windows PowerShell reads a UTF-8 file
 * without a byte-order mark as ANSI, so any non-ASCII byte could corrupt it.
 *
 * The script is fixed; each press rewrites the `restart.json` beside it, so the
 * file on disk always describes the restart that was actually requested.
 */
const HELPER_SOURCE = String.raw`# Restart helper for the DeepSeek Harness Desktop app. ASCII only: Windows
# PowerShell reads a UTF-8 file without a byte-order mark as ANSI.
#
# It takes no arguments: everything it needs is in restart.json beside it. A spaced
# image path cannot survive the cmd /c start launcher, which parses the command
# line itself and splits a path whose last segment contains a space into two
# arguments before PowerShell ever sees it.
$ErrorActionPreference = 'SilentlyContinue'

$root = $PSScriptRoot
$configPath = Join-Path $root 'restart.json'

function Write-Log([string]$Line) {
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -LiteralPath $LogPath -Value ('[' + $stamp + '] ' + $Line) -Encoding utf8
}

$config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -eq $config) { exit 2 }
$ExecutablePath = [string]$config.executable
$LogPath = [string]$config.log
$TargetProcessId = [int]$config.target
$DryRun = [bool]$config.dryRun

# The caller passes the image path with forward slashes; every process reports it
# with backslashes, so compare one spelling only.
$wantedPath = $ExecutablePath.Replace('/', '\')

function Get-AppProcesses {
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $wantedPath })
}

Write-Log ('restart requested: hint pid=' + $TargetProcessId + ' exe=' + $ExecutablePath)

if (-not (Test-Path -LiteralPath $ExecutablePath)) {
  Write-Log 'aborted: the application image does not exist at that path'
  exit 3
}

# Let the page paint the "restarting" state before the socket goes away.
Start-Sleep -Milliseconds 1200

# The shell hands us its own parent, but the Host may sit below an intermediate
# process, so that id is only a hint. The window belongs to the oldest process
# carrying this image, and that is the one worth asking nicely first.
$targets = Get-AppProcesses
$hint = $null
if ($TargetProcessId -gt 0) {
  $candidate = Get-Process -Id $TargetProcessId -ErrorAction SilentlyContinue
  if ($null -ne $candidate -and $candidate.Path -eq $ExecutablePath) { $hint = $candidate }
}
$closest = $null
if ($targets.Count -gt 0) {
  $closest = $targets | Sort-Object StartTime | Select-Object -First 1
}
if ($null -eq $closest) { $closest = $hint }

if ($null -ne $closest) {
  Write-Log ('asking pid ' + $closest.Id + ' to close; ' + $targets.Count + ' process(es) carry this image')
  & taskkill.exe /PID $closest.Id 2>$null | Out-Null
  # A shell that only hides its window on close never leaves the process table,
  # so this wait stays short: the force branch below is the normal path.
  for ($attempt = 0; $attempt -lt 8; $attempt++) {
    Start-Sleep -Milliseconds 350
    if ((Get-AppProcesses).Count -eq 0) { break }
  }
} else {
  Write-Log 'no running process carries this image; nothing to close'
}

$still = Get-AppProcesses
if ($still.Count -gt 0) {
  Write-Log 'the application is still running; stopping its processes'
  foreach ($leftover in $still) {
    try {
      Stop-Process -Id $leftover.Id -Force -ErrorAction Stop
    } catch {
      Write-Log ('could not stop pid ' + $leftover.Id)
    }
  }
  Start-Sleep -Milliseconds 1200
}

$still = Get-AppProcesses
if ($still.Count -gt 0) {
  Write-Log ('stopping the remaining image by name: ' + (Split-Path -Leaf $ExecutablePath))
  & taskkill.exe /F /IM (Split-Path -Leaf $ExecutablePath) 2>$null | Out-Null
  Start-Sleep -Milliseconds 1500
}

if ($DryRun) {
  Write-Log 'dry run: the application was not started again'
  exit 0
}

Start-Sleep -Milliseconds 500
Write-Log 'starting the application again'

# The Host runs with ELECTRON_RUN_AS_NODE=1 and this helper inherits its
# environment. An Electron image started with that variable boots as a plain Node
# process: no window, and it exits within a couple of seconds. Clearing it is the
# difference between "the app came back" and "nothing happened".
foreach ($name in @('ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE')) {
  Remove-Item -LiteralPath ('Env:' + $name) -ErrorAction SilentlyContinue
}

$started = $null
try {
  $started = Start-Process -FilePath $ExecutablePath -WorkingDirectory (Split-Path -Parent $ExecutablePath) -PassThru -ErrorAction Stop
  Write-Log ('start accepted, pid ' + $started.Id)
} catch {
  Write-Log ('the launch itself failed: ' + $_.Exception.Message)
  exit 5
}

# A real boot leaves several processes behind (browser, gpu, renderer, host). One
# lone process is the run-as-node failure, and no process means the launch died.
for ($attempt = 0; $attempt -lt 60; $attempt++) {
  Start-Sleep -Milliseconds 500
  $running = Get-AppProcesses
  if ($running.Count -ge 2) {
    Write-Log ('the application is back, ' + $running.Count + ' processes')
    exit 0
  }
  if ($attempt -eq 9) {
    $started.Refresh()
    if ($started.HasExited) {
      Write-Log 'the launched process exited within 5s and opened no window'
      break
    }
  }
}

$left = Get-AppProcesses
Write-Log ('the application did not come back; ' + $left.Count + ' process(es) carry the image. Start it by hand.')
exit 4
`

/**
 * Whether a request may restart the application.
 *
 * The Desktop shell serves its window from `dsh-app://app` and proxies the page's
 * calls to this listener through `forwardWebRequest`, which deletes the `Origin`
 * header before forwarding. A press made in the app therefore carries no origin
 * at all, and refusing that was the defect this function fixes. An absent origin
 * is still safe: a page of another origin cannot reach this handler without the
 * guard header, and that header forces a CORS preflight this route never answers.
 * When an origin is present it must name this Host.
 * @param origin - the request's `origin` header, if any.
 * @param expected - the origin this Host is bound to, or null while unknown.
 * @returns whether the press may proceed.
 */
function acceptsOrigin(origin, expected) {
  if (origin === undefined || origin === null || origin === '') return true
  if (expected === null) return true
  if (origin === 'dsh-app://app') return true
  return sameApplicationOrigin(origin, expected)
}

/**
 * Compare two origins the way the shell itself does: the loopback spellings of
 * one bound address are the same application, anything else must match exactly.
 * @param origin - the origin the page claims.
 * @param expected - the origin this Host is bound to.
 * @returns whether both name this Host.
 */
function sameApplicationOrigin(origin, expected) {
  let page = null
  let host = null
  try {
    page = new URL(origin)
    host = new URL(expected)
  } catch {
    return false
  }
  if (page.protocol !== host.protocol || page.port !== host.port) return false
  if (page.hostname === host.hostname) return true
  return isLoopbackHostname(page.hostname) && isLoopbackHostname(host.hostname)
}

/**
 * @param hostname - a URL hostname; IPv6 literals keep their brackets.
 * @returns whether it names this machine's loopback interface.
 */
function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * Register the restart endpoint.
 * @param ctx - owning Host context.
 * @param _config - the row declares no configuration.
 */
export function apply(ctx, _config) {
  let logger = null
  try {
    logger = ctx.logger('app-restart')
  } catch {
    logger = null
  }
  /**
   * @param level - logger level name.
   * @param message - one line, English, no secrets.
   */
  const note = (level, message) => {
    try {
      logger?.[level]?.(message)
    } catch {
      // A closed logger must never fail the restart request itself.
    }
  }

  /**
   * Answer one restart request. A state-changing press cannot ride a `resource`
   * route: the carrier answers every non-GET/HEAD method of a resource itself,
   * before the handler runs, so this route owns its own method check.
   * @param request - the page's request.
   * @param response - the server response to own.
   */
  const restart = async (request, response) => {
    try {
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method-not-allowed' }, { allow: 'POST' })
        return
      }
      // DSH's own admission gate: Host and Origin fences plus the signed browser
      // credential this Host issued. The Desktop shell reaches this route through
      // its protocol proxy, which forwards with that cookie and no Origin, so the
      // button keeps working; any other page arriving here has no credential and
      // is refused before the restart is scheduled.
      const rejection = ctx.connection.requestRejection({ headers: request.headers })
      if (rejection !== undefined) {
        sendJson(response, rejection, {
          ok: false,
          error: 'not-admitted',
          detail: 'the request carries no browser credential this Host issued',
        })
        return
      }
      if (request.headers[GUARD_HEADER] !== '1') {
        sendJson(response, 403, { ok: false, error: 'missing-restart-header' })
        return
      }
      const expected = registeredOrigin(ctx)
      if (!acceptsOrigin(request.headers.origin, expected)) {
        sendJson(response, 403, {
          ok: false,
          error: 'cross-origin-restart',
          detail: `this page came from ${String(request.headers.origin)}, the Host is ${expected}`,
        })
        return
      }
      const executable = desktopImage()
      if (executable === null) {
        sendJson(response, 409, {
          ok: false,
          error: 'not-the-desktop-app',
          detail: 'a page served by a plain dsh web Host has no application shell to relaunch',
        })
        return
      }
      const parent = process.ppid
      if (!Number.isInteger(parent) || parent <= 1) {
        sendJson(response, 409, { ok: false, error: 'no-application-process' })
        return
      }
      try {
        const paths = writeHelper({ target: parent, executable })
        spawnHelper(paths.script)
      } catch (error) {
        note('error', `could not schedule the restart: ${describe(error)}`)
        sendJson(response, 500, {
          ok: false,
          error: 'could-not-schedule-restart',
          detail: describe(error),
        })
        return
      }
      note('warn', `restarting the desktop app (pid ${parent})`)
      sendJson(response, 200, { ok: true, pid: parent, executable })
    } catch (error) {
      note('error', `restart request failed: ${describe(error)}`)
      try {
        sendJson(response, 500, { ok: false, error: 'restart-request-failed', detail: describe(error) })
      } catch {
        // The response may already be half written; nothing else to do.
      }
    }
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ENDPOINT,
    handler: restart,
  }))
}

/**
 * Write one JSON response onto a raw server response.
 * @param response - the response object the route owns.
 * @param status - HTTP status.
 * @param payload - JSON body.
 * @param headers - extra response headers.
 */
function sendJson(response, status, payload, headers = {}) {
  const body = JSON.stringify(payload)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  response.end(body)
}

/**
 * Read the origin the Host is actually bound to, so a page of another origin is
 * refused even when it reaches this loopback port.
 * @param ctx - owning Host context.
 * @returns the origin, or null while the listener has no URL form yet.
 */
function registeredOrigin(ctx) {
  try {
    return ctx.webServer.getOrigin()
  } catch {
    return null
  }
}

/**
 * Resolve the Desktop shell's image. Only the Electron shell can be relaunched;
 * a `dsh web` Host has no window and no tray item, so it reports null instead of
 * killing a process that nothing would start again.
 * @returns the executable path, or null outside the Desktop shell.
 */
function desktopImage() {
  if (process.env.ELECTRON_RUN_AS_NODE !== '1') return null
  // The shell publishes the image it launched this Host from; `execPath` is the
  // same file, so it is only the fallback for a Host started another way.
  const candidate = process.env.DSH_DESKTOP_NODE_EXECUTABLE || process.env.DSH_NODE_EXECUTABLE || process.execPath
  if (typeof candidate !== 'string' || !/\.exe$/i.test(candidate)) return null
  return existsSync(candidate) ? candidate : null
}

/**
 * Write the helper next to its log, replacing it only when the text differs so a
 * repeated press does not churn the file.
 * @returns the helper's script and log paths.
 */
function writeHelper(settings) {
  const directory = helperDirectory()
  mkdirSync(directory, { recursive: true })
  const script = join(directory, 'restart.ps1')
  const config = join(directory, 'restart.json')
  const log = join(directory, 'restart.log')
  let current = null
  try {
    current = existsSync(script) ? readFileSync(script, 'utf8') : null
  } catch {
    current = null
  }
  if (current !== HELPER_SOURCE) writeFileSync(script, HELPER_SOURCE, 'utf8')
  // The helper reads this file instead of its command line; see HELPER_SOURCE.
  const request = JSON.stringify({ target: settings.target, executable: settings.executable, log })
  writeFileSync(config, `${request}\n`, 'utf8')
  return { script, log }
}

/**
 * Resolve the helper's directory. The log has to outlive the restart, so it goes
 * beside the harness home rather than under a temporary directory that the
 * application's own temp policy may clean when it exits.
 * @returns the absolute directory path.
 */
function helperDirectory() {
  const home = process.env.DSH_HOME
  const base = typeof home === 'string' && home.length > 0 ? home : tmpdir()
  return join(base, HELPER_DIRECTORY)
}

/**
 * Start the helper outside this process tree and never wait for it: the app it
 * stops is the one running this code.
 *
 * `start` is the only reliable detach here. `spawn(..., { detached: true })` makes
 * Node pass DETACHED_PROCESS, and a console image launched without a console
 * (powershell.exe included) exits at once without executing the script; a plain
 * child is killed together with this process. `cmd /c start "" /min ...` gives the
 * helper its own console and its own parent chain, so both the close and the
 * relaunch survive the app going away.
 * @param script - helper path.
 */
function spawnHelper(script) {
  const child = spawn('cmd.exe', [
    '/d',
    '/c',
    'start',
    '',
    '/min',
    'powershell.exe',
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    // A relative name, resolved against `cwd`: the launcher never has to quote a
    // path, which is the one thing it gets wrong (see HELPER_SOURCE).
    '-File', 'restart.ps1',
  ], {
    detached: false,
    stdio: 'ignore',
    windowsHide: true,
    cwd: dirname(script),
  })
  child.unref()
}

/**
 * @param error - anything thrown.
 * @returns one line naming the failure.
 */
function describe(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
