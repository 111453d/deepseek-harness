/**
 * DeepSeek Harness desktop shell — Electron main process.
 *
 * Spawns the `dsh web` backend as a supervised child process, waits for the
 * HTTP surface to come up, then hosts it in a BrowserWindow. The backend is
 * the real product; this shell only owns its process lifecycle and the
 * window. Plugin hot-reload keeps the backend config live while the window
 * stays open, and the shell restarts the backend if it dies.
 *
 * Backend resolution order:
 *   1. `DSH_DESKTOP_BIN` — an explicit `dsh` entry (built lib or source).
 *   2. The workspace source bin (`apps/cli/src/bin.ts`, via tsx) when this
 *      package runs from a repository checkout.
 *   3. The installed `@deepseek-ai/dsh` package's `lib/bin.js`.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { get as httpGet } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain } from 'electron'

/** Port the backend listens on; the shell probes it for readiness. */
const PORT = Number(process.env.DSH_DESKTOP_PORT ?? 3080)
const HOST = process.env.DSH_DESKTOP_HOST ?? '127.0.0.1'
/** How long to wait for the backend to come up before surfacing an error. */
const BACKEND_READY_TIMEOUT_MS = 30_000

interface BackendHandle {
  child: ChildProcess
  ready: Promise<void>
}

let backend: BackendHandle | undefined

/** Absolute path of this package's own directory (works in source and built layouts). */
const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * Resolve the `dsh` backend entry to spawn. Prefers an explicit override,
 * then the repository BUILT bin — the web surface resolves its browser-plugin
 * roster only against built lib/ artifacts (typert generations, client
 * bundles) — then the source bin as a dev fallback, then the installed
 * package.
 */
// ESM has no global require; the installed-package fallback below needs one.
const require = createRequire(import.meta.url)

function resolveDshEntry(): { bin: string; args: string[] } {
  const override = process.env.DSH_DESKTOP_BIN
  if (override !== undefined && override !== '') {
    // A source entry (.ts) needs tsx's module pipeline: Node's native TS
    // type-stripping cannot resolve the workspace's vendored export maps
    // (const enums, path aliases). Built entries run directly.
    const isSource = override.endsWith('.ts')
    return { bin: override, args: isSource ? ['--import', 'tsx/esm'] : [] }
  }
  // Repository checkout: prefer the built entry; the source bin needs the
  // same build plus a fully healed module fallback, so it is dev-only.
  const repoBuilt = resolve(PACKAGE_ROOT, '../cli/lib/bin.js')
  if (existsSync(repoBuilt)) return { bin: repoBuilt, args: [] }
  const repoSource = resolve(PACKAGE_ROOT, '../cli/src/bin.ts')
  if (existsSync(repoSource)) {
    return { bin: repoSource, args: ['--import', 'tsx/esm'] }
  }
  // Installed package layout: apps/electron/node_modules/@deepseek-ai/dsh/lib/bin.js.
  // The packaged layout unpacks node_modules (asarUnpack) because the spawned
  // backend is a plain Node child: asar files are invisible to it and
  // app.asar is a file, not a directory (spawn ENOTDIR). Map the resolved
  // entry onto the unpacked tree so both the binary and its cwd resolve.
  const installed = require.resolve('@deepseek-ai/dsh/lib/bin.js', { paths: [PACKAGE_ROOT] })
  const bin = installed.replace('.asar/node_modules', '.asar.unpacked/node_modules')
  return { bin, args: [] }
}

/** Probe the backend HTTP surface until it answers or the deadline passes. */
async function waitForBackend(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise<boolean>((resolveProbe) => {
      const probe = httpGet(`http://${HOST}:${port}/`, (res) => {
        res.resume()
        resolveProbe(res.statusCode !== undefined && res.statusCode < 500)
      })
      probe.on('error', () => { resolveProbe(false) })
      probe.setTimeout(1000, () => {
        probe.destroy()
        resolveProbe(false)
      })
    })
    if (ok) return
    await new Promise(resolveWait => setTimeout(resolveWait, 250))
  }
  throw new Error(`dsh backend did not become ready on http://${HOST}:${port} within ${timeoutMs}ms`)
}

/**
 * Resolve the Node executable used to spawn the backend. Inside Electron,
 * `process.execPath` is the Electron binary, not Node — spawning it with
 * `--expose-internals` would launch another Electron instance. Prefer an
 * explicit `NODE` env (npm/pnpm set it), then a `node` on PATH, then
 * Electron's own runtime via `ELECTRON_RUN_AS_NODE`.
 */
function resolveNodeExecutable(): string {
  const explicit = process.env.NODE
  if (explicit !== undefined && explicit !== '') return explicit
  const pathNode = spawnSync('node', ['--version']).status === 0 ? 'node' : undefined
  if (pathNode !== undefined) return pathNode
  return process.execPath
}

/**
 * Start (or restart) the backend child process. A failed spawn or a child
 * that exits before readiness rejects; the caller decides whether to surface
 * an error dialog or retry.
 */
function startBackend(): BackendHandle {
  const { bin, args } = resolveDshEntry()
  // The backend's HMR service needs Node's internal module loader; the
  // shipped `dsh web` launch uses the same flag.
  const nodeBin = process.env.ELECTRON_RUN_AS_NODE === undefined
    ? resolveNodeExecutable()
    : process.execPath
  // The shell hosts the UI in its own BrowserWindow; `--no-open` keeps the
  // backend from also opening the default browser.
  const child = spawn(nodeBin, ['--expose-internals', ...args, bin, 'web', '--host', HOST, '--port', String(PORT), '--no-open'], {
    cwd: dirname(bin),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
  const chunks: Buffer[] = []
  const collect = (stream: NodeJS.ReadableStream | null): void => {
    stream?.on('data', (chunk: Buffer) => chunks.push(chunk))
  }
  collect(child.stdout)
  collect(child.stderr)
  const ready = waitForBackend(PORT, BACKEND_READY_TIMEOUT_MS)
  // If the child dies before readiness, surface its output in the rejection.
  const exitWatcher = new Promise<never>((_resolve, reject) => {
    child.once('exit', (code, signal) => {
      const output = Buffer.concat(chunks).toString('utf8').trim()
      reject(new Error(`dsh backend exited early (code=${code ?? 'null'}, signal=${signal ?? 'null'})${output ? `:\n${output}` : ''}`))
    })
    // A failed spawn emits 'error' (not 'exit'); surface it the same way.
    child.once('error', (error) => {
      reject(new Error(`dsh backend failed to spawn: ${error.message}`))
    })
  })
  return {
    child,
    ready: Promise.race([ready, exitWatcher]),
  }
}

/** Tear down the backend child, best-effort, and await its exit. */
async function stopBackend(handle: BackendHandle): Promise<void> {
  const { child } = handle
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>(resolveExited => child.once('exit', () => { resolveExited() }))
  child.kill('SIGTERM')
  // Give the graceful path a moment, then force-kill.
  const timer = setTimeout(() => { child.kill('SIGKILL') }, 3000)
  await exited
  clearTimeout(timer)
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    title: 'DeepSeek Harness',
    // Window/taskbar icon: ICO carries the multi-size set on Windows,
    // PNG everywhere else; macOS ignores this in favour of the bundle ICNS.
    icon: process.platform === 'win32'
      ? resolve(PACKAGE_ROOT, 'build/icon.ico')
      : resolve(PACKAGE_ROOT, 'build/icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.js', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })
  void win.loadURL(`http://${HOST}:${PORT}/`)
  return win
}

/** Show a modal error and quit; used when the backend cannot come up. */
function fatal(message: string): void {
  dialog.showErrorBox('DeepSeek Harness', message)
  app.quit()
}

void app.whenReady().then(async () => {
  ipcMain.handle('backend:status', () => ({
    port: PORT,
    pid: backend?.child.pid ?? null,
    alive: backend !== undefined && backend.child.exitCode === null,
  }))
  try {
    backend = startBackend()
    await backend.ready
  } catch (error) {
    fatal(error instanceof Error ? error.message : String(error))
    return
  }
  createMainWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', (event) => {
  // Keep the backend alive long enough to be torn down cleanly.
  if (backend !== undefined && backend.child.exitCode === null) {
    event.preventDefault()
    void stopBackend(backend).finally(() => {
      backend = undefined
      app.quit()
    })
  }
})
