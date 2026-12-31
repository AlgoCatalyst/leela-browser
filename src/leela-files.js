// SPDX-License-Identifier: GPL-3.0-or-later
//
// Loads the files of leela-worker.js, checks them, and keeps them on the device.
// They come from the folder that this program is in, and from nowhere else.
//
// Written in December 2026. Plain script: in a worker it is loaded with
// importScripts and defines `LeelaFiles`; under Node it is `require`d.
(function (root) {
  'use strict';

  const KEPT_AS = 'leela-files';
  const AT_ONCE = 3;
  const TRIES = 3;
  const WAITS_MS = 1000;

  const here = (name) => new URL(name, root.location.href).href;
  /**
   * Files are kept by their SHA-256, and not by the folder of this program, which can have the
   * version in its name. So a new version only loads what has changed.
   */
  const FILES = here(`/${KEPT_AS}/`);
  const placeOf = ({ sha256 }) => FILES + sha256;
  const placeOfNote = (name) => here(`/${KEPT_AS}-notes/${name}`);
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  /** Undefined where a browser doesn't keep anything, such as on an insecure page. */
  const open = () => Promise.resolve()
    .then(() => root.caches && root.caches.open(KEPT_AS)).catch(() => undefined);

  const unpack = (blob) =>
    new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();

  async function check(blob, { file, bytes, sha256 }) {
    if (blob.size !== bytes) throw new Error(`${file} is not whole`);
    // Browsers only hash on secure pages.
    if (!root.crypto || !root.crypto.subtle) return;
    const hash = new Uint8Array(await root.crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
    const hex = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
    if (hex !== sha256) throw new Error(`${file} is not the expected file`);
  }

  /**
   * The packed file. Its size is only expected, because another version of the
   * packer makes another one. Whether it is right shows once it is unpacked.
   */
  async function fetchOnce(about, onBytes) {
    const answer = await root.fetch(here(about.file));
    if (!answer.ok || !answer.body) throw new Error(`${about.file} answered ${answer.status}`);
    const pieces = [];
    const reader = answer.body.getReader();
    let got = 0;
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      pieces.push(next.value);
      got += next.value.length;
      onBytes(Math.min(got, about.sent));
    }
    return new Blob(pieces);
  }

  /** One file, from the device or the network, unpacked. */
  async function bring(about, kept, onBytes) {
    const mine = kept && await kept.match(placeOf(about));
    if (mine) {
      try {
        const blob = await mine.blob().then(unpack);
        await check(blob, about);
        onBytes(about.sent);
        return blob;
      } catch {
        // Something has happened to it on the device, so it comes again.
      }
    }
    for (let i = 1; ; i += 1) {
      try {
        const packed = await fetchOnce(about, onBytes);
        const blob = await unpack(packed).catch(() => {
          throw new Error(`${about.file} is not whole`);
        });
        await check(blob, about);
        // Without room on the device it's loaded again next time.
        if (kept) await kept.put(placeOf(about), new Response(packed)).catch(() => {});
        return blob;
      } catch (error) {
        if (i === TRIES) throw error;
        await sleep(WAITS_MS * i);
      }
    }
  }

  /** All of [list] as Blobs, a few at once. [onProgress] hears how many bytes are here. */
  async function bringAll(list, onProgress) {
    const kept = await open();
    const got = list.map(() => 0);
    const blobs = [];
    let next = 0;
    const lane = async () => {
      while (next < list.length) {
        const i = next++;
        blobs[i] = await bring(list[i], kept, (bytes) => {
          got[i] = bytes;
          onProgress(got.reduce((a, b) => a + b, 0));
        });
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, lane));
    return blobs;
  }

  /** Those of [list] that aren't on the device yet. */
  async function missing(list) {
    const kept = await open();
    const names = new Set(kept && (await kept.keys()).map(({ url }) => url));
    return list.filter((about) => !names.has(placeOf(about)));
  }

  /** Deletes every kept file that isn't in [list]. */
  async function forgetAllBut(list) {
    const kept = await open();
    if (!kept) return;
    const wanted = new Set(list.map(placeOf));
    const old = (await kept.keys())
      .filter(({ url }) => url.startsWith(FILES) && !wanted.has(url));
    await Promise.all(old.map((request) => kept.delete(request)));
  }

  /** A few words that stay beside the files, "" if there are none. */
  async function readNote(name) {
    const kept = await open();
    const found = kept && await kept.match(placeOfNote(name));
    return found ? found.text() : '';
  }
  async function writeNote(name, text) {
    const kept = await open();
    if (kept) await kept.put(placeOfNote(name), new Response(text)).catch(() => {});
  }

  /** Deletes the files and the notes. */
  const forgetAll = async () => void (root.caches && await root.caches.delete(KEPT_AS));

  const listed = async () => {
    const answer = await root.fetch(here('files.json'));
    if (!answer.ok) throw new Error(`files.json answered ${answer.status}`);
    return answer.json();
  };

  const api = { bringAll, missing, forgetAllBut, forgetAll, readNote, writeNote, listed };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LeelaFiles = api;
})(typeof self !== 'undefined' ? self : globalThis);
