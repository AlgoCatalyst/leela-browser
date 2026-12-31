// SPDX-License-Identifier: GPL-3.0-or-later
//
// Loads a file from its makers. Servers fail for a moment now and then, and one of them would stop
// every build that needs it, so it tries three times.
const TRIES = 3

/** Only a file that [isRight] comes back. */
export async function download(address, isRight, waitMs = 3000) {
  for (let i = 1; ; i += 1) {
    try {
      const answer = await fetch(address)
      if (!answer.ok) throw new Error(`${address} says ${answer.status}.`)
      const bytes = Buffer.from(await answer.arrayBuffer())
      if (!isRight(bytes)) throw new Error(`${address} isn't the file that we know.`)
      return bytes
    } catch (error) {
      if (i === TRIES) throw error
      console.log(`${error.message} Once more.`)
      await new Promise((done) => setTimeout(done, i * waitMs))
    }
  }
}
