// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { sourceOf } from '../tools/source.mjs'

const HERE = fileURLToPath(new URL('..', import.meta.url))
const made = mkdtempSync(join(tmpdir(), 'leela-'))
after(() => rmSync(made, { recursive: true }))

test('has every file that Git has, and no other', (t) => {
  let known
  try {
    known = execFileSync('git', ['ls-files'], { cwd: HERE, encoding: 'utf8', stdio: 'pipe' })
  } catch {
    // Whoever has it out of the archive has no Git.
  }
  if (!known) return t.skip('Not in Git.')
  assert.deepEqual(sourceOf(HERE), known.trim().split('\n').sort())
})
test('leaves out everything else that lies there, such as a finished build', () => {
  for (const file of sourceOf(HERE)) cpSync(join(HERE, file), join(made, file))
  const before = sourceOf(made)
  const strays = [
    ...['notes.md', '.env', 'references.json', 'out/leela-worker.js', 'out/source.tar.gz', 'out/src/a.js'],
    ...['networks/t1-256x10-distilled-swa-2432500.pb.gz', 'networks/.DS_Store', 'src/leela-worker.js.orig'],
    ...['tools/__pycache__/make_recipe.cpython-314.pyc', 'test/out/a.test.mjs'],
  ]
  for (const file of strays) {
    mkdirSync(join(made, file, '..'), { recursive: true })
    writeFileSync(join(made, file), 'stray')
  }
  assert.deepEqual(sourceOf(made), before)
  assert.ok(before.includes('build.mjs') && before.includes('src/leela-worker.js'))
})
