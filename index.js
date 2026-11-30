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
 * The helper must outlive this process, so it is spawned into its own process
 * group and never targeted by the tree kill (`taskkill /T` would take it down
 * with us). Everything it needs is written under `%TEMP%/dsh-app-restart`,
 * including a log that survives the restart and explains what happened.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'

export const inject = ['webServer']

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
 * It is parameterised rather than generated per press so the script on disk can
 * be inspected, and so a failed restart leaves the exact command behind.
 */
const HELPER_SOURCE = String.raw`param(
  [Parameter(Mandatory=$true)][int]$TargetProcessId,
  [Parameter(Mandatory=$true)][string]$ExecutablePath,
  [Parameter(Mandatory=$true)][string]$LogPath,
  [switch]$NoRelaunch
)
$ErrorActionPreference = 'Continue'

function Write-Log([string]$Line) {
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  Add-Content -LiteralPath $LogPath -Value ('[' + $stamp + '] ' + $Line) -Encoding utf8
}

function Get-AppProcesses {
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $ExecutablePath })
}

Write-Log ('restart requested: pid=' + $TargetProcessId + ' exe=' + $ExecutablePath)

if (-not (Test-Path -LiteralPath $ExecutablePath)) {
  Write-Log 'aborted: the application image does not exist at that path'
  exit 3
}

# Let the page paint the "restarting" state before the socket goes away.
Start-Sleep -Milliseconds 1200

# The close request is only safe on a process this image actually owns: the shell
# hands us its own parent, and a stale id may now belong to something else.
$target = $null
try { $target = Get-Process -Id $TargetProcessId -ErrorAction SilentlyContinue } catch { $target = $null }
$targetPath = $null
if ($null -ne $target) {
  try { $targetPath = $target.Path } catch { $targetPath = $null }
}

if ($null -ne $target -and $targetPath -eq $ExecutablePath) {
  Write-Log 'asking the application to close'
  & taskkill.exe /PID $TargetProcessId 2>$null | Out-Null
  # A shell that only hides its window on close never leaves the process table,
  # so this wait stays short: the force branch below is the normal path.
  for ($attempt = 0; $attempt -lt 8; $attempt++) {
    Start-Sleep -Milliseconds 350
    if ($null -eq (Get-Process -Id $TargetProcessId -ErrorAction SilentlyContinue)) { break }
  }
} elseif ($null -ne $target) {
  Write-Log 'the given pid is not the application; skipping the close request'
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

if ($NoRelaunch) {
  Write-Log 'dry run: the application was not started again'
  exit 0
}

Start-Sleep -Milliseconds 500
Write-Log 'starting the application again'
Start-Process -FilePath $ExecutablePath -WorkingDirectory (Split-Path -Parent $ExecutablePath) -ErrorAction SilentlyContinue
# The image takes a few seconds to appear; report the outcome only after it has
# had the same budget the close request got.
for ($attempt = 0; $attempt -lt 20; $attempt++) {
  Start-Sleep -Milliseconds 500
  if ((Get-AppProcesses).Count -gt 0) {
    Write-Log 'the application is back'
    exit 0
  }
}

Write-Log 'the application did not come back; start it by hand'
exit 4
`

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
      if (request.headers[GUARD_HEADER] !== '1') {
        sendJson(response, 403, { ok: false, error: 'missing-restart-header' })
        return
      }
      const expected = registeredOrigin(ctx)
      if (expected !== null && request.headers.origin !== expected) {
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
        const paths = writeHelper()
        spawnHelper(paths.script, {
          target: parent,
          executable,
          log: paths.log,
        })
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
  const candidate = process.env.DSH_NODE_EXECUTABLE || process.execPath
  if (typeof candidate !== 'string' || !/\.exe$/i.test(candidate)) return null
  return existsSync(candidate) ? candidate : null
}

/**
 * Write the helper next to its log, replacing it only when the text differs so a
 * repeated press does not churn the file.
 * @returns the helper's script and log paths.
 */
function writeHelper() {
  const directory = helperDirectory()
  mkdirSync(directory, { recursive: true })
  const script = join(directory, 'restart.ps1')
  let current = null
  try {
    current = existsSync(script) ? readFileSync(script, 'utf8') : null
  } catch {
    current = null
  }
  if (current !== HELPER_SOURCE) writeFileSync(script, HELPER_SOURCE, 'utf8')
  return { script, log: join(directory, 'restart.log') }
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
 * Start the helper in its own process group and never wait for it: the app it
 * stops is the one running this code.
 * @param script - helper path.
 * @param args - target process id, image path, and log path.
 */
function spawnHelper(script, args) {
  const child = spawn('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle', 'Hidden',
    '-ExecutionPolicy', 'Bypass',
    '-File', script,
    '-TargetProcessId', String(args.target),
    '-ExecutablePath', args.executable,
    '-LogPath', args.log,
  ], {
    detached: true,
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
