#!/usr/bin/env node
/**
 * Ensure the packaged desktop app ships a working Linux sandbox backend.
 *
 * The Linux runner chain in `@deepseek-ai/dsh-sandbox-local` prefers `bwrap`
 * and falls back to the `landlock-run` launcher from
 * `@deepseek-ai/node-addon-landlock-run-linux-<arch>`. The launcher binary
 * lives in that platform package's git-ignored `bin/` directory (built by
 * `native/landlock-run`'s `build:native` with a static-musl toolchain, by
 * record in CI). electron-builder copies the package directory into
 * `app.asar.unpacked`, so when the workspace checkout never ran
 * `build:native`, the packaged platform package has no `bin/` and the
 * backend fails closed with `SandboxUnavailableError` ("no usable sandbox
 * backend") — the launcher path resolves to a nonexistent file.
 *
 * This script makes the packaged app reproducible on any Linux host without
 * a musl toolchain: when the workspace platform package's `bin/` is missing,
 * it fetches the CI-published npm tarball for this architecture and unpacks
 * the launcher into place. The fetched binary is verified against the
 * package's declared `cpu` (ELF `e_machine`) before it is written, so a
 * wrong-architecture tarball never masquerades as a working launcher. When a
 * local binary already exists, nothing is fetched and it is not re-verified:
 * local builds remain the source of record for development.
 *
 * Non-Linux hosts have no platform package at all; the script is a no-op
 * there (the Linux chain is unreachable, so nothing to ship).
 */

import { spawnSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)), '..', '..')
const PLATFORM_PACKAGES = join(ROOT, 'native', 'landlock-run', 'packages')
const LAUNCHER_BIN = 'landlock-run'
const VERSION = '0.1.1'

/** The npm registry tarball URL for a scoped package: the scope stays in the path, the file name drops it. */
const TARBALL_URL = (name) => {
  const match = /^(@[^/]+)\/(.+)$/u.exec(name)
  if (match === null) throw new Error(`ensure-landlock: unexpected package name ${name}`)
  return `https://registry.npmjs.org/${match[1]}/${match[2]}/-/${match[2]}-${VERSION}.tgz`
}

const elfiMachine = new Map([
  ['x64', 62],    // EM_X86_64
  ['arm64', 183], // EM_AARCH64
])

function platformPackageName() {
  return `@deepseek-ai/node-addon-landlock-run-linux-${process.arch}`
}

/** The ELF e_machine of a file, or undefined when it is not an ELF binary. */
function elfMachine(filePath) {
  const buf = readFileSync(filePath)
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x464C457F) return undefined
  return buf.readUInt16LE(18)
}

function fetchToFile(url, dest) {
  return new Promise((resolvePromise, reject) => {
    const request = get(url, (response) => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(new Error(`GET ${url} → HTTP ${response.statusCode}`))
        return
      }
      pipeline(response, createWriteStream(dest)).then(resolvePromise, reject)
    })
    request.on('error', reject)
    request.setTimeout(30_000, () => request.destroy(new Error('download timed out')))
  })
}

/** Extract one entry (path within the tarball) to a destination directory, via system tar. */
function extractEntry(tarball, entry, dest) {
  const result = spawnSync('tar', ['-xzf', tarball, '-C', dest, entry], { encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`tar extract failed: ${result.stderr || result.stdout || 'status ' + result.status}`)
  }
}

async function ensureLinuxLauncher() {
  if (process.platform !== 'linux') {
    console.log('ensure-landlock: non-Linux host — no landlock platform package to ship, nothing to do.')
    return
  }
  const expectedMachine = elfiMachine.get(process.arch)
  if (expectedMachine === undefined) {
    throw new Error(`ensure-landlock: no landlock-run platform package for architecture ${process.arch}`)
  }
  const pkgDir = join(PLATFORM_PACKAGES, `linux-${process.arch}`)
  const binDir = join(pkgDir, 'bin')
  const launcher = join(binDir, LAUNCHER_BIN)
  if (existsSync(launcher)) {
    console.log(`ensure-landlock: ${launcher} already present — leaving local build in place.`)
    return
  }
  const name = platformPackageName()
  const tarball = join(tmpdir(), `${name.replace(/@|\//g, '-')}-${VERSION}.tgz`)
  const url = TARBALL_URL(name)
  console.log(`ensure-landlock: ${launcher} missing — fetching ${url}`)
  await fetchToFile(url, tarball)
  const extractDir = join(tmpdir(), `landlock-${process.pid}`)
  mkdirSync(extractDir, { recursive: true })
  try {
    extractEntry(tarball, 'package/bin/' + LAUNCHER_BIN, extractDir)
  } finally {
    // The tarball is consumed; drop it so a failed extract cannot be reused silently.
    const fs = await import('node:fs/promises')
    await fs.rm(tarball, { force: true })
  }
  const fetched = join(extractDir, 'package', 'bin', LAUNCHER_BIN)
  if (!existsSync(fetched)) {
    throw new Error(`ensure-landlock: ${url} contains no package/bin/${LAUNCHER_BIN}`)
  }
  const machine = elfMachine(fetched)
  if (machine !== expectedMachine) {
    throw new Error(`ensure-landlock: ${url} ships ELF e_machine ${machine}, expected ${expectedMachine} for ${process.arch}`)
  }
  mkdirSync(binDir, { recursive: true })
  const fs = await import('node:fs/promises')
  await fs.copyFile(fetched, launcher)
  await fs.chmod(launcher, 0o755)
  await fs.rm(extractDir, { recursive: true, force: true })
  console.log(`ensure-landlock: installed ${launcher} (ELF e_machine ${machine}, ${VERSION}).`)
}

ensureLinuxLauncher().catch((error) => {
  console.error(`ensure-landlock: ${error instanceof Error ? error.message : error}`)
  process.exit(1)
})
