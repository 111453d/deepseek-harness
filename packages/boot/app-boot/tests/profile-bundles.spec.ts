/**
 * Profile bundle-list watching of `dsh-app-boot`: `watchProfileBundles`
 * re-composes the boot include's patch list when the profile manifest
 * (`package.json`, whose `dsh.profile.bundles` drives which bundle layers
 * mount) changes — the runtime half of `dsh plugin add/remove` taking
 * effect without a process restart.
 */

import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Hmr from '@deepseek-ai/cordis-plugin-hmr'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import {
  boot,
  watchProfileBundles,
} from '../src/index.ts'

const NAME = 'dsh-test-bin'

const tmp = (): string => mkdtempSync(join(tmpdir(), 'dsh-profile-bundles-'))

async function eventually(test: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!test()) {
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

const settleChokidarChangeThrottle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 75))

function writeTree(dir: string): string {
  writeFileSync(join(dir, 'noop.mjs'), [
    'export const name = "noop"',
    'export function apply(_ctx, config = {}) {',
    '  if (config.fail) throw new Error("candidate config failed")',
    '}',
    '',
  ].join('\n'))
  writeFileSync(join(dir, 'cordis.yml'), '- id: noop\n  name: ./noop.mjs\n  config:\n    value: base\n')
  return join(dir, 'cordis.yml')
}

function entryConfig(ctx: Context, id: string): unknown {
  return [...ctx.loader.entries()].find(entry => entry.options.id === id)?.options.config
}

describe('watchProfileBundles', () => {
  afterEach(() => {
    delete process.env.DSH_HOME
  })

  it('reapplies a freshly composed patch list when the manifest changes', { timeout: 20_000 }, async () => {
    const dir = tmp()
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: {} }))
    // Base tree: noop row owned by the "boot" patch list.
    const basePatches: PatchOptions[] = [{ id: 'noop', config: { value: 'boot' } }]
    const ctx = await boot(NAME, writeTree(dir), basePatches)
    await ctx.plugin(Timer)
    await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
    // The compose callback models a launcher re-reading the manifest: a
    // bundle list change toggles an extra inserted row (a newly installed
    // bundle's patch would insert `plugin-extra` here).
    let bundleInstalled = false
    const compose = (): PatchOptions[] => [
      ...basePatches,
      ...bundleInstalled ? [{ insert: [{ id: 'plugin-extra', name: './noop.mjs' }] }] : [],
    ]
    const dispose = await watchProfileBundles(ctx, { binName: NAME, filename: manifest, compose })
    try {
      expect([...ctx.loader.entries()].some(entry => entry.options.id === 'plugin-extra')).toBe(false)
      // "Install" the plugin: flip the bundle list, then touch the manifest.
      bundleInstalled = true
      writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: { 'plugin-extra': '1.0.0' } }))
      await eventually(
        () => [...ctx.loader.entries()].some(entry => entry.options.id === 'plugin-extra'),
        'manifest change did not insert the new bundle row',
      )
      await settleChokidarChangeThrottle()
      // "Remove" the plugin: the compose callback stops emitting its row.
      bundleInstalled = false
      writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: {} }))
      await eventually(
        () => ![...ctx.loader.entries()].some(entry => entry.options.id === 'plugin-extra'),
        'manifest change did not remove the uninstalled bundle row',
      )
    } finally {
      await dispose()
      await ctx.fiber.dispose()
    }
  })

  it('keeps the previous generation when the fresh composition fails', { timeout: 20_000 }, async () => {
    const dir = tmp()
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: {} }))
    const basePatches: PatchOptions[] = [{ id: 'noop', config: { value: 'boot' } }]
    const ctx = await boot(NAME, writeTree(dir), basePatches)
    await ctx.plugin(Timer)
    await ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
    const failures: Array<{ filename: string; error: Error }> = []
    ctx.on('hmr/config-update-failed', (failedFilename, error) => {
      failures.push({ filename: failedFilename, error })
    })
    let fail = false
    let recovered = false
    const compose = (): PatchOptions[] => {
      if (fail) throw new Error('candidate bundle layer failed')
      return [
        ...basePatches,
        ...recovered ? [{ insert: [{ id: 'plugin-recovered', name: './noop.mjs' }] }] : [],
      ]
    }
    const dispose = await watchProfileBundles(ctx, { binName: NAME, filename: manifest, compose })
    try {
      fail = true
      writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: { bad: '1.0.0' } }))
      await eventually(() => failures.length === 1, 'failed candidate was not broadcast')
      expect(failures[0]).toMatchObject({ filename: manifest })
      expect(failures[0]?.error).toBeInstanceOf(Error)
      // The mounted tree keeps the previous good generation.
      expect(entryConfig(ctx, 'noop')).toEqual({ value: 'boot' })
      await settleChokidarChangeThrottle()
      // Recovery: a subsequent good candidate re-applies. Write a manifest
      // with a changed dependency set so the watcher sees a real change
      // event (an identical rewrite may be coalesced by chokidar). The
      // recovered generation inserts a marker row, making the re-apply
      // observable without relying on a second failure broadcast.
      fail = false
      recovered = true
      writeFileSync(manifest, JSON.stringify({ name: 'p', dependencies: { good: '2.0.0' } }))
      await eventually(
        () => [...ctx.loader.entries()].some(entry => entry.options.id === 'plugin-recovered'),
        'recovery was not re-applied',
      )
      expect(failures).toHaveLength(1)
    } finally {
      await dispose()
      await ctx.fiber.dispose()
    }
  })

  it('fails loud when HMR or the root Include is absent', async () => {
    const dir = tmp()
    const manifest = join(dir, 'package.json')
    writeFileSync(manifest, JSON.stringify({ name: 'p' }))
    const withoutHmr = await boot(NAME, writeTree(dir))
    await expect(watchProfileBundles(withoutHmr, {
      binName: NAME,
      filename: manifest,
      compose: () => [],
    })).rejects.toThrow('requires the Cordis HMR service')
    await withoutHmr.fiber.dispose()

    const withoutInclude = new Context()
    withoutInclude.baseUrl = `file://${tmp()}/`
    await withoutInclude.plugin(Loader)
    await withoutInclude.plugin(Timer)
    await withoutInclude.plugin(Hmr, { root: [], ignored: [], debounce: 0 })
    await expect(watchProfileBundles(withoutInclude, {
      binName: NAME,
      filename: manifest,
      compose: () => [],
    })).rejects.toThrow('requires the root Include entry')
    await withoutInclude.fiber.dispose()
  })
})
