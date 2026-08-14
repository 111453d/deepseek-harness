/**
 * Runtime plugin hot-reload over a profile manifest: `dsh plugin add/remove`
 * rewrites `dsh.profile.bundles` in the profile's `package.json` after pnpm
 * settles; a long-lived surface recomposes its boot include from a fresh
 * `loadProfile` (the same composition `apps/cli`'s `composeLive` builds), so
 * newly installed bundles mount and removed ones unmount without a restart.
 * This suite stages a fake installation (bundle packages on disk), boots a
 * real Loader tree through `boot()` with a watch-only HMR service, and drives
 * the `loadProfile` + `watchProfileBundles` path the launcher uses.
 */

import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Hmr from '@deepseek-ai/cordis-plugin-hmr'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, loadProfile, watchProfileBundles } from '@deepseek-ai/dsh-app-boot'

const NAME = 'dsh-test-bin'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'dsh-plugin-hot-reload-'))

async function eventually(test: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

interface StagedProfile {
  home: string
  profileDir: string
  /** The fake dsh installation anchor (its node_modules holds the bundles). */
  installAnchor: string
}

/**
 * Stage a fake dsh installation plus one profile. `installAnchor` points at
 * the fake app's package.json; its node_modules holds every bundle package,
 * and the profile's node_modules links them (as pnpm would).
 */
function stageProfile(initialBundles: string[], availableBundles: Record<string, string>): StagedProfile {
  const home = tmp()
  const profileDir = join(home, 'profiles', 'web')
  mkdirSync(join(profileDir), { recursive: true })
  // Profile manifest: the bundles list is what `dsh plugin add` mutates.
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web',
    dsh: { profile: { bundles: initialBundles } },
    dependencies: Object.fromEntries(initialBundles.map(name => [name, '0.0.0'])),
  }))
  // The launcher's profile root (empty entry list; the include anchors here).
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n')
  // Fake installation: node_modules with each available bundle package.
  const appDir = join(home, 'app')
  const nodeModules = join(appDir, 'node_modules')
  mkdirSync(nodeModules, { recursive: true })
  for (const [name, patchYaml] of Object.entries(availableBundles)) {
    const dir = join(nodeModules, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name,
      version: '0.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }))
    writeFileSync(join(dir, 'cordis.patch.yml'), patchYaml)
    // Bundles may ship their own plugin modules; stage one when the patch
    // references it by package name (the Loader resolves the bare name from
    // the fake installation's node_modules, mirroring a real install).
    if (patchYaml.includes('/noop.mjs')) {
      writeFileSync(join(dir, 'noop.mjs'), [
        'export const name = "noop"',
        'export function apply() {}',
        '',
      ].join('\n'))
    }
  }
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'dsh-app', dependencies: {} }))
  // Simulate pnpm's install into the profile: the profile's node_modules
  // exposes the same bundles the fake installation resolves. Node's
  // parent-directory walk from the profile then finds package names.
  const profileNodeModules = join(profileDir, 'node_modules')
  mkdirSync(profileNodeModules, { recursive: true })
  for (const name of Object.keys(availableBundles)) {
    mkdirSync(dirname(join(profileNodeModules, name)), { recursive: true })
    symlinkSync(join(nodeModules, name), join(profileNodeModules, name))
  }
  return { home, profileDir, installAnchor: join(appDir, 'package.json') }
}

/** Boot a loader tree over the staged profile with an HMR service, then watch the manifest. */
async function bootWatcher(staged: StagedProfile, compose: () => PatchOptions[]) {
  const ctx = await boot(NAME, join(staged.profileDir, 'cordis.yml'), compose(), undefined,
    pathToFileURL(`${staged.profileDir}/node_modules/`).href)
  await ctx.plugin(Timer)
  await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
  const dispose = await watchProfileBundles(ctx, {
    binName: NAME,
    filename: join(staged.profileDir, 'package.json'),
    compose,
  })
  return { ctx, dispose }
}

function insertedIds(ctx: Context): string[] {
  return [...ctx.loader.entries()].map(entry => entry.options.id).filter((id): id is string => id !== undefined)
}

describe('runtime plugin hot reload over the profile manifest', () => {
  afterEach(() => {
    delete process.env.DSH_HOME
  })

  it('mounts a newly installed bundle layer and unmounts a removed one without restart', { timeout: 20_000 }, async () => {
    const staged = stageProfile([], {
      // The extra bundle inserts a row referencing a plugin module by
      // package name — the same shape a real bundle's patch uses (its rows
      // name packages the installation resolves).
      '@example/extra': '- insert:\n    - id: plugin-extra\n      name: "@example/extra/noop.mjs"\n',
    })
    // The launcher's composeLive: fresh loadProfile per generation.
    const compose = (): PatchOptions[] => {
      const fresh = loadProfile(NAME, 'web', staged.installAnchor, staged.home, { userLayer: false })
      return structuredClone(fresh.layers.flatMap(layer => layer.patches))
    }
    const { ctx, dispose } = await bootWatcher(staged, compose)
    try {
      expect(insertedIds(ctx)).not.toContain('plugin-extra')
      // Simulate `dsh plugin add @example/extra`: the bundle joins the list.
      const manifestPath = join(staged.profileDir, 'package.json')
      writeFileSync(manifestPath, JSON.stringify({
        name: 'dsh-profile-web',
        dsh: { profile: { bundles: ['@example/extra'] } },
        dependencies: { '@example/extra': '0.0.0' },
      }))
      await eventually(
        () => insertedIds(ctx).includes('plugin-extra'),
        'newly installed bundle layer was not mounted live',
      )
      // Give chokidar a beat to settle between the two manifest writes so
      // the remove is a distinct change event (rapid rewrites can coalesce).
      await new Promise(resolve => setTimeout(resolve, 200))
      // Simulate `dsh plugin remove @example/extra`: the bundle leaves the list.
      writeFileSync(manifestPath, JSON.stringify({
        name: 'dsh-profile-web',
        dsh: { profile: { bundles: [] } },
        dependencies: {},
      }))
      await eventually(
        () => !insertedIds(ctx).includes('plugin-extra'),
        'removed bundle layer was not unmounted live',
      )
    } finally {
      await dispose()
      await ctx.fiber.dispose()
    }
  })
})
