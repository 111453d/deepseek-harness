import { mkdtempSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, type Plugin } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import PluginInventoryGateway from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

const activePlugin: Plugin.Function = () => {}
const pendingPlugin: Plugin.Object = {
  inject: ['neverReady'],
  apply() {},
}

async function harness(): Promise<{
  ctx: Context
  inventory: PluginInventoryGateway
}> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Loader)
  ctx.loader.builtins.active = activePlugin
  ctx.loader.builtins.pending = pendingPlugin
  await ctx.plugin(PluginInventoryGateway)
  const inventory = ctx.get('pluginInventory') as PluginInventoryGateway
  return { ctx, inventory }
}

describe('PluginInventoryGateway', () => {
  it('publishes direct list and setEnabled methods under the pluginInventory namespace', async () => {
    const { inventory } = await harness()
    expect(inventory.typertRemote).toMatchObject({
      serviceKey: 'pluginInventory',
      namespace: 'pluginInventory',
    })
    expect(remoteMethods(inventory)).toEqual([
      { method: 'list', invocation: { kind: 'direct' } },
      { method: 'setEnabled', invocation: { kind: 'direct' } },
    ])
  })

  it('projects current non-group Loader entries without a second cache', async () => {
    const { ctx, inventory } = await harness()
    const activeId = await ctx.loader.create({ name: 'cordis:active' })
    const pendingId = await ctx.loader.create({ name: 'cordis:pending' })
    const disabledId = await ctx.loader.create({
      name: 'cordis:not-installed',
      disabled: true,
    })
    await ctx.loader.create({ name: 'cordis:active', group: true })

    const snapshot = inventory.list()
    expect(snapshot.entries).toHaveLength(3)
    expect(snapshot.entries).toEqual(expect.arrayContaining([
      {
        entryId: activeId,
        moduleName: 'cordis:active',
        enabled: true,
        fiberPhase: 'active',
      },
      {
        entryId: pendingId,
        moduleName: 'cordis:pending',
        enabled: true,
        fiberPhase: 'pending',
      },
      {
        entryId: disabledId,
        moduleName: 'cordis:not-installed',
        enabled: false,
        fiberPhase: null,
      },
    ]))

    await ctx.loader.update(activeId, { disabled: true })
    expect(inventory.list().entries.find(entry => entry.entryId === activeId)).toEqual({
      entryId: activeId,
      moduleName: 'cordis:active',
      enabled: false,
      fiberPhase: null,
    })

    await ctx.loader.remove(pendingId)
    expect(inventory.list().entries.some(entry => entry.entryId === pendingId)).toBe(false)
  })

  it('toggles a Loader entry at runtime through setEnabled', async () => {
    const { ctx, inventory } = await harness()
    const id = await ctx.loader.create({ name: 'cordis:active' })
    expect(inventory.list().entries.find(entry => entry.entryId === id)?.enabled).toBe(true)

    await inventory.setEnabled(id, false)
    expect(inventory.list().entries.find(entry => entry.entryId === id)?.enabled).toBe(false)
    expect(ctx.loader.resolve(id)?.disabled).toBe(true)

    await inventory.setEnabled(id, true)
    expect(inventory.list().entries.find(entry => entry.entryId === id)?.enabled).toBe(true)
    expect(ctx.loader.resolve(id)?.disabled).toBe(false)
  })

  it('fails loudly for an unknown entry id', async () => {
    const { inventory } = await harness()
    await expect(inventory.setEnabled('no-such-entry', false))
      .rejects.toThrow('no loader entry')
  })

  it('persists enablement to the profile patch file when configured', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-inventory-'))
    const patchPath = join(dir, 'cordis.patch.yml')
    writeFileSync(patchPath, [
      '# keep this comment',
      '- insert:',
      '    - id: other',
      "      name: '@example/other'",
      '',
    ].join('\n'))
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(Loader)
    ctx.loader.builtins.active = activePlugin
    await ctx.plugin(PluginInventoryGateway, { patchPath })
    const inventory = ctx.get('pluginInventory') as PluginInventoryGateway
    const id = await ctx.loader.create({ name: 'cordis:active' })

    await inventory.setEnabled(id, false)
    const disabledText = await readFile(patchPath, 'utf8')
    expect(disabledText).toContain(`- id: ${id}`)
    expect(disabledText).toContain('disabled: true')
    expect(disabledText).toContain('# keep this comment')

    await inventory.setEnabled(id, true)
    const enabledText = await readFile(patchPath, 'utf8')
    expect(enabledText).not.toContain(`id: ${id}`)
    expect(enabledText).toContain('# keep this comment')
  })
})
