import { crc32 } from 'node:zlib';

/**
 * Cover type detection and structure check from the uploaded bytes alone (SPEC:312, D-081). Never decodes pixels:
 * one forward pass over at most 5 MB, no allocation beyond the input, so cost is bounded by the size limit.
 * Returns undefined for anything that isn't a complete, well-formed PNG or JPEG (signature-only, truncated, trailing
 * bytes, broken chunk or segment lengths, bad CRCs).
 */
export type CoverType = 'image/png' | 'image/jpeg';

export function detectCoverType(buf: Buffer): CoverType | undefined {
  if (startsWith(buf, PNG_SIGNATURE)) return isValidPng(buf) ? 'image/png' : undefined;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return isValidJpeg(buf) ? 'image/jpeg' : undefined;
  }
  return undefined;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIMENSION = 0x7fffffff; // PNG spec: 1 .. 2^31 - 1

function startsWith(buf: Buffer, prefix: Buffer): boolean {
  return buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);
}

/** Allowed bit depths per PNG colour type (PNG spec, 11.2.2). */
const PNG_BIT_DEPTHS: Record<number, number[]> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/**
 * PNG: chunks of length (≤ 2^31-1) + type (4 ASCII letters, reserved bit clear) + data + CRC-32 that must match.
 * IHDR first (13 bytes, valid size/depth/colour type/methods); PLTE at most once, before IDAT, required for palette
 * images and forbidden for greyscale; one or more consecutive IDAT chunks starting with a valid zlib header; no
 * unknown critical chunk; IEND (empty) last, with nothing after it.
 */
function isValidPng(buf: Buffer): boolean {
  let pos = PNG_SIGNATURE.length;
  let colourType = -1;
  let sawPlte = false;
  let idatState: 'none' | 'in' | 'after' = 'none';
  const zlibHead: number[] = [];

  while (pos + 12 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    if (length > 0x7fffffff || pos + 12 + length > buf.length) return false;
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (!/^[A-Za-z]{4}$/.test(type) || (buf[pos + 6]! & 0x20) !== 0) return false;
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (crc32(buf.subarray(pos + 4, pos + 8 + length)) >>> 0 !== buf.readUInt32BE(pos + 8 + length)) return false;
    const first = pos === PNG_SIGNATURE.length;
    const critical = (buf[pos + 4]! & 0x20) === 0;
    pos += 12 + length;

    if (first !== (type === 'IHDR')) return false;
    if (idatState === 'in' && type !== 'IDAT') idatState = 'after';
    switch (type) {
      case 'IHDR': {
        if (length !== 13) return false;
        const width = data.readUInt32BE(0);
        const height = data.readUInt32BE(4);
        const [depth, ct, compression, filter, interlace] = [data[8]!, data[9]!, data[10]!, data[11]!, data[12]!];
        if (width < 1 || width > MAX_PNG_DIMENSION || height < 1 || height > MAX_PNG_DIMENSION) return false;
        if (!PNG_BIT_DEPTHS[ct]?.includes(depth)) return false;
        if (compression !== 0 || filter !== 0 || interlace > 1) return false;
        colourType = ct;
        break;
      }
      case 'PLTE':
        if (sawPlte || idatState !== 'none' || colourType === 0 || colourType === 4) return false;
        if (length === 0 || length % 3 !== 0 || length > 256 * 3) return false;
        sawPlte = true;
        break;
      case 'IDAT':
        if (idatState === 'after' || (colourType === 3 && !sawPlte)) return false;
        idatState = 'in';
        for (let i = 0; i < data.length && zlibHead.length < 2; i++) zlibHead.push(data[i]!);
        break;
      case 'IEND':
        if (length !== 0 || idatState === 'none' || pos !== buf.length) return false;
        return isZlibHeader(zlibHead);
      default:
        if (critical) return false; // an unknown critical chunk
    }
  }
  return false; // ran out of bytes before IEND: truncated
}

/** RFC 1950: deflate (CM 8), window ≤ 32 KB, header checksum, no preset dictionary (PNG forbids one). */
function isZlibHeader([cmf, flg]: number[]): boolean {
  if (cmf === undefined || flg === undefined) return false;
  return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && (cmf * 256 + flg) % 31 === 0 && (flg & 0x20) === 0;
}

const isSof = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

/**
 * JPEG: SOI, then marker segments with valid lengths. Exactly one SOF (precision 8/12/16, height and width ≥ 1, 1–4
 * components, length matching, sampling factors 1–4, table ids 0–3) before the first SOS; each SOS (1–4 components,
 * length matching) is followed by entropy-coded data that must reach a marker (byte stuffing and restart markers
 * allowed); EOI last, with nothing after it. Reserved markers are rejected.
 */
function isValidJpeg(buf: Buffer): boolean {
  let pos = 2; // after SOI
  let sawSof = false;
  let sawSos = false;

  for (;;) {
    if (pos >= buf.length || buf[pos] !== 0xff) return false;
    while (pos < buf.length && buf[pos] === 0xff) pos++; // fill bytes
    if (pos >= buf.length) return false;
    const marker = buf[pos++]!;

    if (marker === 0xd9) return sawSof && sawSos && pos === buf.length; // EOI
    if (marker === 0x01) continue; // TEM: no length
    if (marker === 0x00 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) return false;
    const known =
      isSof(marker) ||
      [0xc4, 0xcc, 0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf, 0xfe].includes(marker) ||
      (marker >= 0xe0 && marker <= 0xef);
    if (!known) return false;

    if (pos + 2 > buf.length) return false;
    const length = buf.readUInt16BE(pos);
    if (length < 2 || pos + length > buf.length) return false;
    const seg = buf.subarray(pos + 2, pos + length);
    pos += length;

    if (isSof(marker)) {
      if (sawSof || seg.length < 6) return false;
      const precision = seg[0]!;
      const height = seg.readUInt16BE(1);
      const width = seg.readUInt16BE(3);
      const nf = seg[5]!;
      if (![8, 12, 16].includes(precision) || height < 1 || width < 1 || nf < 1 || nf > 4) return false;
      if (seg.length !== 6 + 3 * nf) return false;
      for (let c = 0; c < nf; c++) {
        const sampling = seg[6 + 3 * c + 1]!;
        const h = sampling >> 4;
        const v = sampling & 0x0f;
        if (h < 1 || h > 4 || v < 1 || v > 4 || seg[6 + 3 * c + 2]! > 3) return false;
      }
      sawSof = true;
    } else if (marker === 0xdd) {
      if (seg.length !== 2) return false; // DRI
    } else if (marker === 0xda) {
      if (!sawSof || seg.length < 1) return false;
      const ns = seg[0]!;
      if (ns < 1 || ns > 4 || seg.length !== 4 + 2 * ns) return false;
      sawSos = true;
      // Entropy-coded data: runs to the next marker other than a stuffed 0xFF00 or a restart marker.
      for (;;) {
        if (pos + 1 >= buf.length) return false; // truncated inside the scan
        if (buf[pos] !== 0xff) {
          pos++;
          continue;
        }
        const next = buf[pos + 1]!;
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) {
          pos += 2;
          continue;
        }
        break; // a marker (or fill bytes before one): back to the segment loop
      }
    }
  }
}
