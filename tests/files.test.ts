import { mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contentTypeFor, fileNameFromUrl, isPdf, safeFileName, saveDeduped } from '../src/files.js';
import { rejectionOf } from './helpers.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'band-files-'));
const bytes = (s: string) => new Uint8Array(Buffer.from(s));

describe('safeFileName', () => {
  it('keeps an ordinary name as it is', () => {
    expect(safeFileName('MPX 2027 Calendar.pdf')).toBe('MPX 2027 Calendar.pdf');
    expect(safeFileName('Résumé (final).docx')).toBe('Résumé (final).docx');
  });

  it('can never leave the directory or hide itself', () => {
    expect(safeFileName('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFileName('a/b\\c:d*e?f"g<h>i|j')).toBe('a_b_c_d_e_f_g_h_i_j');
    expect(safeFileName('.hidden')).toBe('hidden');
    expect(safeFileName('tab\there\u0000')).toBe('tab_here_');
  });

  it('an empty or dot-only name becomes band-file; a huge one is cut, keeping its extension', () => {
    expect(safeFileName('')).toBe('band-file');
    expect(safeFileName(' .. ')).toBe('band-file');
    const long = `${'x'.repeat(400)}.pdf`;
    const safe = safeFileName(long);
    expect(safe.length).toBeLessThanOrEqual(200);
    expect(safe.endsWith('.pdf')).toBe(true);
  });
});

describe('saveDeduped', () => {
  it('writes the bare name when free, else "name (1).ext", "name (2).ext" — never overwriting', async () => {
    const dir = tmp();
    const a = await saveDeduped(dir, 'Form.pdf', bytes('one'));
    const b = await saveDeduped(dir, 'Form.pdf', bytes('two'));
    const c = await saveDeduped(dir, 'Form.pdf', bytes('three'));
    expect([a, b, c]).toEqual([join(dir, 'Form.pdf'), join(dir, 'Form (1).pdf'), join(dir, 'Form (2).pdf')]);
    expect(readFileSync(a, 'utf8')).toBe('one');
    expect(readFileSync(c, 'utf8')).toBe('three');
    expect(statSync(a).mode & 0o777).toBe(0o600);
  });

  it('a name without an extension numbers at the end; a sanitized name is what is saved', async () => {
    const dir = tmp();
    await saveDeduped(dir, 'README', bytes('1'));
    expect(await saveDeduped(dir, 'README', bytes('2'))).toBe(join(dir, 'README (1)'));
    expect(await saveDeduped(dir, '../x.txt', bytes('3'))).toBe(join(dir, '_x.txt'));
    expect(readdirSync(dir).sort()).toEqual(['README', 'README (1)', '_x.txt']);
  });

  it('never writes through a planted symlink: the name counts as taken', async () => {
    const dir = tmp();
    const outside = join(tmp(), 'target.txt');
    writeFileSync(outside, 'untouched');
    symlinkSync(outside, join(dir, 'a.txt'));
    expect(await saveDeduped(dir, 'a.txt', bytes('new'))).toBe(join(dir, 'a (1).txt'));
    expect(readFileSync(outside, 'utf8')).toBe('untouched');
  });

  it('gives up after 1000 taken names, and surfaces other write errors', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'f'), '');
    for (let i = 1; i < 1000; i++) writeFileSync(join(dir, `f (${i})`), '');
    expect((await rejectionOf(saveDeduped(dir, 'f', bytes('x')))).message).toMatch(/free file name/);
    expect((await rejectionOf(saveDeduped(join(dir, 'missing-dir'), 'g', bytes('x')))).message).toMatch(/ENOENT/);
  });
});

describe('contentTypeFor / isPdf / fileNameFromUrl', () => {
  it('prefers the declared type unless it is generic, then the extension', () => {
    expect(contentTypeFor('a.pdf', 'application/pdf')).toBe('application/pdf');
    expect(contentTypeFor('a.pdf', 'application/octet-stream')).toBe('application/pdf');
    expect(contentTypeFor('a.PDF', undefined)).toBe('application/pdf');
    expect(contentTypeFor('a.txt', undefined)).toBe('text/plain');
    expect(contentTypeFor('a.jpeg', undefined)).toBe('image/jpeg');
    expect(contentTypeFor('a.weird', undefined)).toBe('application/octet-stream');
    expect(contentTypeFor('noext', 'binary/octet-stream')).toBe('application/octet-stream');
  });

  it('sniffs a PDF by its magic bytes or its type', () => {
    expect(isPdf(bytes('%PDF-1.7'), 'application/octet-stream')).toBe(true);
    expect(isPdf(bytes('hello'), 'application/pdf')).toBe(true);
    expect(isPdf(bytes('hello'), 'text/plain')).toBe(false);
  });

  it('reads the file name from the last path segment of a signed URL', () => {
    expect(fileNameFromUrl('https://x.invalid/k/band/r/abc.pdf/1/MPX+2027+Calendar.pdf?tc=1')).toBe('MPX 2027 Calendar.pdf');
    expect(fileNameFromUrl('https://x.invalid/a/%E2%82%AC%20b.txt')).toBe('€ b.txt');
    expect(fileNameFromUrl('https://x.invalid/')).toBeUndefined();
    expect(fileNameFromUrl('https://x.invalid/%E0%A4%A')).toBeUndefined();
    expect(fileNameFromUrl('not a url')).toBeUndefined();
  });
});
