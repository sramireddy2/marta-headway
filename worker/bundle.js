/*
 * The format of one hour of archived feed copies.
 *
 * Written by the relay and read by tools/history, so it lives in one place and the two cannot
 * drift apart:
 *
 *   "HWA1"                        four bytes, so a wrong file is recognised at once
 *   then, for each copy:
 *     time taken                  seconds since 1970, four bytes, big-endian
 *     length                      four bytes, big-endian
 *     the copy                    MARTA's protobuf, untouched
 */

const MAGIC = [0x48, 0x57, 0x41, 0x31];

/** @param {Array<{atSeconds: number, bytes: Uint8Array}>} copies */
export function encodeBundle(copies) {
    let size = MAGIC.length;
    for (const copy of copies) size += 8 + copy.bytes.length;
    const out = new Uint8Array(size);
    const view = new DataView(out.buffer);
    out.set(MAGIC, 0);
    let at = MAGIC.length;
    for (const copy of copies) {
        view.setUint32(at, copy.atSeconds);
        view.setUint32(at + 4, copy.bytes.length);
        out.set(copy.bytes, at + 8);
        at += 8 + copy.bytes.length;
    }
    return out;
}

/**
 * @param {Uint8Array} bundle
 * @returns {Array<{atSeconds: number, bytes: Uint8Array}>}
 */
export function decodeBundle(bundle) {
    if (bundle.length < MAGIC.length || MAGIC.some((byte, i) => bundle[i] !== byte)) {
        throw new Error('not an archive bundle: it does not start with HWA1');
    }
    const view = new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength);
    const copies = [];
    let at = MAGIC.length;
    while (at < bundle.length) {
        if (at + 8 > bundle.length) throw new Error('archive bundle is cut short at byte ' + at);
        const atSeconds = view.getUint32(at);
        const length = view.getUint32(at + 4);
        if (at + 8 + length > bundle.length) throw new Error('archive bundle is cut short at byte ' + at);
        copies.push({ atSeconds, bytes: bundle.subarray(at + 8, at + 8 + length) });
        at += 8 + length;
    }
    return copies;
}
