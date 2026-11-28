import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { register } from 'node:module'
import test from 'node:test'

register('./ts-loader.mjs', import.meta.url)

// Use the real installed host exports: syntax checks alone cannot catch renamed
// Pi APIs or broken .js-to-.ts imports. Never execute tools or start sessions.
test('all auto-discovered local extension entrypoints import against installed Pi', async () => {
  const root = new URL('../extensions/', import.meta.url)
  let count = 0
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      // Pi discovers a subdirectory only through index.ts/index.js or a package
      // manifest, so parked folders such as extensions/disabled/ are skipped.
      const entries = await readdir(new URL(`${entry.name}/`, root), { withFileTypes: true })
      if (!entries.some((child) => child.isFile() && ['index.ts', 'index.js'].includes(child.name))) continue
      count += 1
      const url = new URL(`${entry.name}/index.ts`, root)
      const extension = await import(url.href)
      assert.equal(typeof extension.default, 'function', url.pathname)
      continue
    }
    if (!entry.name.endsWith('.ts')) continue
    const url = new URL(entry.name, root)
    const extension = await import(url.href)
    assert.equal(typeof extension.default, 'function', url.pathname)
    count++
  }
  assert.ok(count >= 10)
})

test('the permission gate is auto-discovered and its parked v1 is not', async () => {
  const root = new URL('../extensions/', import.meta.url)
  const entries = await readdir(root, { withFileTypes: true })
  assert.ok(entries.some((entry) => entry.isFile() && entry.name === 'permission-gate.ts'))
  assert.ok(entries.some((entry) => entry.isDirectory() && entry.name === 'backup'))
  const backup = await readdir(new URL('backup/', root), { withFileTypes: true })
  assert.ok(!backup.some((entry) => entry.isFile() && ['index.ts', 'index.js'].includes(entry.name)))
})
