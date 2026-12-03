// Saving and naming downloaded files. A download never overwrites: the file
// is created exclusively (O_EXCL, and O_NOFOLLOW so a planted symlink counts as
// taken rather than being written through) under the bare name, then
// "name (1).ext", "name (2).ext", … — the numbering a browser's Downloads
// folder uses, so a re-download sits beside the first copy.

import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';

/** How many numbered names to try before giving up. */
const MAX_DEDUPE = 1000;
const MAX_NAME_LENGTH = 200;

/**
 * A file name safe to create in a directory: one path component (separators,
 * reserved and control characters become `_`), no leading dots (no hidden
 * files, no `..`), at most 200 characters with the extension kept;
 * `band-file` when nothing usable is left.
 */
export function safeFileName(title: string): string {
  // eslint-disable-next-line no-control-regex
  let name = title.replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '_').trim().replace(/^\.+/, '').trim();
  if (!name || /^[.\s]*$/.test(name)) return 'band-file';
  if (name.length > MAX_NAME_LENGTH) {
    const { base, ext } = splitExt(name);
    name = base.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
  }
  return name;
}

/** `a.b.pdf` → `{base: 'a.b', ext: '.pdf'}`; no dot (or only a leading one) → no extension. */
function splitExt(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? { base: name.slice(0, dot), ext: name.slice(dot) } : { base: name, ext: '' };
}

/**
 * Write `bytes` into `dir` as `title` (made safe), or the first free
 * `title (n).ext`; resolves to the path written. Created `0600`.
 */
export async function saveDeduped(dir: string, title: string, bytes: Uint8Array): Promise<string> {
  const { base, ext } = splitExt(safeFileName(title));
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  for (let n = 0; n < MAX_DEDUPE; n++) {
    const path = join(dir, n === 0 ? `${base}${ext}` : `${base} (${n})${ext}`);
    let handle;
    try {
      handle = await open(path, flags, 0o600);
    } catch (err) {
      // EEXIST: the name is taken; ELOOP: a symlink sits there — also taken.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ELOOP') continue;
      throw err;
    }
    try {
      await handle.writeFile(bytes);
    } finally {
      await handle.close();
    }
    return path;
  }
  throw new Error(`No free file name for "${base}${ext}" in ${dir} after ${MAX_DEDUPE} tries.`);
}

const TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  md: 'text/markdown',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  mp3: 'audio/mpeg',
  mp4: 'video/mp4',
  hwp: 'application/x-hwp',
};

const GENERIC = new Set(['application/octet-stream', 'binary/octet-stream', 'application/download', 'application/force-download']);

/** The file's type: the declared one unless it is generic, else by extension, else octet-stream. */
export function contentTypeFor(name: string, declared: string | undefined): string {
  if (declared && !GENERIC.has(declared)) return declared;
  const ext = splitExt(name).ext.slice(1).toLowerCase();
  return TYPES[ext] ?? 'application/octet-stream';
}

/** A PDF by its declared type or its `%PDF-` magic. */
export function isPdf(bytes: Uint8Array, contentType: string): boolean {
  return contentType === 'application/pdf' || Buffer.from(bytes.subarray(0, 5)).toString('latin1') === '%PDF-';
}

/** The decoded last path segment of a URL (`+` is a space, as BAND's file links write it). */
export function fileNameFromUrl(url: string): string | undefined {
  try {
    const last = new URL(url).pathname.split('/').pop();
    return last ? decodeURIComponent(last.replace(/\+/g, ' ')) : undefined;
  } catch {
    return undefined;
  }
}
