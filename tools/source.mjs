// SPDX-License-Identifier: GPL-3.0-or-later
//
// Which files are the source of this program. Everybody gets them, so they're named, and whatever
// else lies here stays out: a finished build, a download, somebody's notes.
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

const SOURCE = {
  '': /^(\.gitattributes|LICENSE|NOTICE\.txt|README\.md|build\.mjs|runtime\.json)$/,
  networks: /^[\w-]+(\.weights)?\.json$|^[\w-]+\.f(16|32)\.onnx\.gz$/,
  src: /^leela-\w+\.js$/,
  test: /^\w+\.test\.mjs$/,
  tools: /^\w+\.(html|mjs|py)$/,
}

/** Their names, seen from [folder], in alphabetical order. */
export function sourceOf(folder) {
  const files = Object.entries(SOURCE).flatMap(([within, isSource]) =>
    readdirSync(join(folder, within), { withFileTypes: true })
      .filter((entry) => entry.isFile() && isSource.test(entry.name))
      .map(({ name }) => (within ? `${within}/${name}` : name)),
  )
  return files.sort()
}
