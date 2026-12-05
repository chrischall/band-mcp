import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { textOf, type TestHarness } from '@chrischall/mcp-utils/test';
import { registerFileTools } from '../src/tools/files.js';
import { encodeCursor } from '../src/tools/shared.js';
import { NOW_MS, fixture, ok, toolHarness, untrustedPayload } from './helpers.js';

// A tiny one-page PDF whose text layer says "Fee schedule: 1st PAYMENT $200".
const PDF = readFileSync(new URL('./fixtures/sample.pdf', import.meta.url));

/** A minimal PDF with one text line per page (Helvetica) — for page-count cases. */
function makePdf(pages: string[]): Uint8Array {
  const n = pages.length;
  const objs: string[] = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${n} >>`];
  pages.forEach((text, i) => {
    const stream = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${3 + n * 2} 0 R >> >> >>`);
    objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  let out = '%PDF-1.4\n';
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

let harness: TestHarness | undefined;
afterEach(async () => {
  await harness?.close();
  harness = undefined;
  vi.unstubAllEnvs();
});

const FILE_HOST = 'https://files.example.invalid';
const SIGNED = `${FILE_HOST}/k/band/r/abc.pdf/1/Sample+Form.pdf?tc=signed-token`;

const pdfResponse = (body: Uint8Array = PDF, headers: Record<string, string> = {}) => () =>
  new Response(Buffer.from(body), { status: 200, headers: { 'content-type': 'application/pdf', ...headers } });

interface CallOpts {
  files?: Record<string, () => Response>;
  env?: Record<string, string | undefined>;
}

async function call(name: string, args: Record<string, unknown>, script: unknown[], opts: CallOpts = {}) {
  await harness?.close();
  const outDir = mkdtempSync(join(tmpdir(), 'band-dl-'));
  const t = await toolHarness(registerFileTools, script, {
    env: { MCP_USER_TZ: 'America/New_York', BAND_OUTPUT_DIR: outDir, ...opts.env },
    files: opts.files ?? { [SIGNED.split('?')[0]!]: pdfResponse() },
  });
  harness = t.harness;
  const result = await t.harness.callTool(name, args);
  return { result, sent: t.sent, downloads: t.downloads, outDir };
}

/** get_post with the given attachment.file map (the keyed-object shape get_post sends). */
const postWithFiles = (files: Record<string, unknown>) => ok({ post: { post_no: 5, attachment: { file: files, photo: {} } } });
const FILE_7 = { id: 7, title: 'Sample Form.pdf', extension: 'pdf', file_size: PDF.length, is_restricted: false, origin: 'post' };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

describe('band_download_file — post files', () => {
  it('checks the file on the post, resolves the signed link, and saves it under its title', async () => {
    const { result, sent, downloads, outDir } = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [
      postWithFiles({ 7: FILE_7 }),
      ok({ url: SIGNED, token: 'x' }),
    ]);
    expect(sent.map((s) => s.path)).toEqual(['/v2.0.0/get_post', '/v1.1/get_file_url']);
    expect(sent[1]!.query.get('band_no')).toBe('9');
    expect(sent[1]!.query.get('file_id')).toBe('7');
    expect(downloads).toEqual([SIGNED]);
    const p = untrustedPayload<Any>(result);
    expect(p).toEqual({ path: join(outDir, 'Sample Form.pdf'), title: 'Sample Form.pdf', bytes: PDF.length, content_type: 'application/pdf' });
    expect(readFileSync(p.path)).toEqual(PDF);
    expect(textOf(result)).not.toContain('signed-token');
  });

  it('never overwrites: a second download is saved as "name (1).ext"', async () => {
    const first = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({ url: SIGNED })]);
    const dir = first.outDir;
    await harness?.close();
    const t = await toolHarness(registerFileTools, [ok({ url: SIGNED })], {
      env: { BAND_OUTPUT_DIR: dir },
      files: { [SIGNED.split('?')[0]!]: pdfResponse() },
    });
    harness = t.harness;
    const second = untrustedPayload<Any>(await t.harness.callTool('band_download_file', { band_no: 9, file_id: 7 }));
    expect(second.path).toBe(join(dir, 'Sample Form (1).pdf'));
    expect(readdirSync(dir).sort()).toEqual(['Sample Form (1).pdf', 'Sample Form.pdf']);
  });

  it('a link with no file name anywhere is saved as band-file', async () => {
    const bare = `${FILE_HOST}/`;
    const { result } = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({ url: `${bare}?tc=1` })], {
      files: { [bare]: pdfResponse() },
    });
    expect(untrustedPayload<Any>(result).title).toBe('band-file');
  });

  it('without post_no it skips the post check and names the file from the response', async () => {
    const { result, sent } = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({ url: SIGNED })], {
      files: { [SIGNED.split('?')[0]!]: pdfResponse(PDF, { 'content-disposition': "attachment; filename*=UTF-8''Real%20Name.pdf" }) },
    });
    expect(sent.map((s) => s.path)).toEqual(['/v1.1/get_file_url']);
    expect(untrustedPayload<Any>(result).title).toBe('Real Name.pdf');
  });

  it('a file not on the post, a restricted file and an expired file are clear errors before any download', async () => {
    const missing = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 8 }, [postWithFiles({ 7: FILE_7 })]);
    expect(missing.result.isError).toBe(true);
    expect(textOf(missing.result)).toMatch(/File 8 is not attached to post 5/);
    expect(missing.sent).toHaveLength(1);

    const restricted = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [postWithFiles({ 7: { ...FILE_7, is_restricted: true } })]);
    expect(textOf(restricted.result)).toMatch(/"Sample Form.pdf" is restricted/);
    expect(restricted.downloads).toEqual([]);

    const expired = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [
      postWithFiles({ 7: { ...FILE_7, expires_at: NOW_MS - 86_400_000 } }),
    ]);
    expect(textOf(expired.result)).toMatch(/"Sample Form.pdf" expired on .* and can no longer be downloaded/);
    expect(expired.sent).toHaveLength(1);

    // the feed's array shape, and a file that never expires, both pass
    const arr = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [
      ok({ post: { attachment: { file: [{ ...FILE_7, expires_at: 2_147_483_647_000 }] } } }),
      ok({ url: SIGNED }),
    ]);
    expect(arr.result.isError).toBeFalsy();
    // a file with no title is named by its id
    const untitled = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [postWithFiles({ 7: { id: 7, is_restricted: true } })]);
    expect(textOf(untitled.result)).toMatch(/"file 7" is restricted/);
    // a post with no attachment at all
    const bare = await call('band_download_file', { band_no: 9, post_no: 5, file_id: 7 }, [ok({})]);
    expect(textOf(bare.result)).toMatch(/not attached to post 5/);
  });

  it("BAND's own refusal and an expired link surface as errors", async () => {
    const gone = await call('band_download_file', { band_no: 9, file_id: 7 }, [{ result_code: 200, result_data: { message: 'The file does not exist.' } }]);
    expect(textOf(gone.result)).toMatch(/The file does not exist/);
    const noUrl = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({})]);
    expect(textOf(noUrl.result)).toMatch(/did not return a download link/);
    const refused = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({ url: SIGNED })], {
      files: { [SIGNED.split('?')[0]!]: () => new Response('', { status: 401 }) },
    });
    expect(textOf(refused.result)).toMatch(/HTTP 401.*expired/);
    expect(textOf(refused.result)).not.toContain('signed-token');
  });
});

describe('band_download_file — comment and chat files', () => {
  it('a comment file goes through get_file_url_by_comment with the post_comment key', async () => {
    const { result, sent } = await call('band_download_file', { band_no: 9, post_no: 5, comment_id: 3 }, [ok({ file_url: SIGNED })]);
    expect(sent[0]!.path).toBe('/v2.0.0/get_file_url_by_comment');
    expect(JSON.parse(sent[0]!.query.get('content_key')!)).toEqual({ content_type: 'post_comment', post_no: 5, comment_id: 3 });
    expect(sent[0]!.query.get('is_https_enabled')).toBe('true');
    expect(untrustedPayload<Any>(result).title).toBe('Sample Form.pdf');
    const none = await call('band_download_file', { band_no: 9, post_no: 5, comment_id: 3 }, [ok({})]);
    expect(textOf(none.result)).toMatch(/Comment 3 on post 5 has no file/);
  });

  it('a chat file goes through get_chat_file_url with the message id', async () => {
    const { result, sent } = await call('band_download_file', { channel_id: 'CHAN1', message_id: 9001 }, [ok({ file_url: SIGNED })]);
    expect(sent[0]!.path).toBe('/v1.0.0/get_chat_file_url');
    expect(sent[0]!.query.get('channel_id')).toBe('CHAN1');
    expect(sent[0]!.query.get('msg_id')).toBe('9001');
    expect(result.isError).toBeFalsy();
    const none = await call('band_download_file', { channel_id: 'CHAN1', message_id: 9001 }, [ok({})]);
    expect(textOf(none.result)).toMatch(/Chat message 9001 has no file/);
  });

  it('rejects an incomplete or mixed target before calling BAND', async () => {
    for (const args of [
      {},
      { band_no: 9 },
      { file_id: 7 },
      { channel_id: 'CHAN1' },
      { message_id: 1 },
      { band_no: 9, comment_id: 3 },
      { band_no: 9, file_id: 7, channel_id: 'CHAN1', message_id: 1 },
      { band_no: 9, post_no: 5, comment_id: 3, file_id: 7 },
    ]) {
      const { result, sent } = await call('band_download_file', args, []);
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(sent).toHaveLength(0);
    }
  });
});

describe('band_download_file — inline', () => {
  it('inline:"text" extracts a PDF\'s text with its page count (nothing saved)', async () => {
    const { result, outDir } = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: SIGNED })]);
    const p = untrustedPayload<Any>(result);
    expect(p).toMatchObject({ title: 'Sample Form.pdf', content_type: 'application/pdf', page_count: 1, bytes: PDF.length });
    expect(p.text).toContain('1st PAYMENT $200');
    expect(p.path).toBeUndefined();
    expect(readdirSync(outDir)).toEqual([]);
  });

  it('inline:"text" reads a plain-text file as UTF-8, and refuses a binary one', async () => {
    const txtUrl = `${FILE_HOST}/k/notes.txt`;
    const txt = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${txtUrl}?tc=1` })], {
      files: { [txtUrl]: () => new Response('Practice moves to 6pm — bring water.', { headers: { 'content-type': 'text/plain; charset=utf-8' } }) },
    });
    expect(untrustedPayload<Any>(txt.result)).toMatchObject({ title: 'notes.txt', content_type: 'text/plain', text: 'Practice moves to 6pm — bring water.' });

    const jpgUrl = `${FILE_HOST}/k/photo.jpg`;
    const jpg = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${jpgUrl}?tc=1` })], {
      files: { [jpgUrl]: () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'content-type': 'image/jpeg' } }) },
    });
    expect(jpg.result.isError).toBe(true);
    expect(textOf(jpg.result)).toMatch(/reads PDFs and plain-text files.*image\/jpeg/);
  });

  it('inline:"text" cuts very long text and says so; an unreadable PDF is an error', async () => {
    const bigUrl = `${FILE_HOST}/k/big.txt`;
    const big = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${bigUrl}?tc=1` })], {
      files: { [bigUrl]: () => new Response('a'.repeat(250_000), { headers: { 'content-type': 'text/plain' } }) },
    });
    const p = untrustedPayload<Any>(big.result);
    expect(p.text.length).toBe(200_000);
    expect(p.truncated).toBe(true);
    expect(p.caveat).toMatch(/first 200000 characters/);

    const badUrl = `${FILE_HOST}/k/broken.pdf`;
    const bad = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${badUrl}?tc=1` })], {
      files: { [badUrl]: () => new Response('%PDF-1.4 garbage', { headers: { 'content-type': 'application/pdf' } }) },
    });
    expect(bad.result.isError).toBe(true);
    expect(textOf(bad.result)).toMatch(/Could not read the PDF/);
  });

  it('inline:"text" heads each page of a multi-page PDF, and says when pages were left unread', async () => {
    const url = `${FILE_HOST}/k/two.pdf`;
    const two = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${url}?tc=1` })], {
      files: {
        [url]: pdfResponse(
          makePdf([
            `Page one says hello there friends. ${'Rehearsal runs from six to nine on Thursdays. '.repeat(3)}`,
            `Page two says goodbye now friends. ${'Bring water, sticks, and a pencil every week. '.repeat(3)}`,
          ]),
        ),
      },
    });
    const p = untrustedPayload<Any>(two.result);
    expect(p.page_count).toBe(2);
    expect(p.caveat).toBeUndefined();
    expect(p.text).toMatch(/^## Page 1\n\nPage one says hello[\s\S]*## Page 2\n\nPage two says goodbye/);

    const many = Array.from({ length: 301 }, (_, i) => `This is page number ${i + 1} of a very long handbook`);
    const long = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${url}?tc=1` })], {
      files: { [url]: pdfResponse(makePdf(many)) },
    });
    const q = untrustedPayload<Any>(long.result);
    expect(q.page_count).toBe(301);
    expect(q.caveat).toMatch(/only the first 300 of 301 pages were read/);
  });

  it('inline:"text" on a PDF with almost no text layer notes it is probably scanned', async () => {
    const scanUrl = `${FILE_HOST}/k/scan.pdf`;
    const blank = readFileSync(new URL('./fixtures/blank.pdf', import.meta.url));
    const { result } = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'text' }, [ok({ url: `${scanUrl}?tc=1` })], {
      files: { [scanUrl]: pdfResponse(blank) },
    });
    expect(untrustedPayload<Any>(result).caveat).toMatch(/likely scanned/);
  });

  it('inline:"base64" returns the file as an embedded resource, capped', async () => {
    const { result, outDir } = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'base64' }, [ok({ url: SIGNED })]);
    const blocks = result.content as Any[];
    expect(untrustedPayload<Any>({ content: [blocks[0]] } as Any)).toMatchObject({ title: 'Sample Form.pdf', bytes: PDF.length });
    const res = blocks.find((b) => b.type === 'resource');
    expect(res.resource.mimeType).toBe('application/pdf');
    expect(Buffer.from(res.resource.blob, 'base64')).toEqual(PDF);
    expect(readdirSync(outDir)).toEqual([]);

    const bigUrl = `${FILE_HOST}/k/huge.bin`;
    const big = await call('band_download_file', { band_no: 9, file_id: 7, inline: 'base64' }, [ok({ url: `${bigUrl}?tc=1` })], {
      files: { [bigUrl]: () => new Response(new Uint8Array(11 * 1024 * 1024)) },
    });
    expect(big.result.isError).toBe(true);
    expect(textOf(big.result)).toMatch(/omit inline to save it/i);
  });

  it('on a hosted server the default returns a signed download link instead of writing the runner disk', async () => {
    // deliverFile PUTs to the blob gateway with the global fetch: answer it here (no network).
    const put = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 201 }));
    vi.stubGlobal('fetch', put);
    try {
      const { result, outDir } = await call('band_download_file', { band_no: 9, file_id: 7 }, [ok({ url: SIGNED })], {
        env: { MCP_BLOB_BASE_URL: 'https://blobs.example.invalid/b/reg1', MCP_BLOB_SIGNING_KEY: 'k'.repeat(64) },
      });
      expect(result.isError, textOf(result)).toBeFalsy();
      expect(readdirSync(outDir)).toEqual([]);
      expect(put).toHaveBeenCalledTimes(1);
      expect(String(put.mock.calls[0]![0])).toMatch(/^https:\/\/blobs\.example\.invalid\/b\/reg1\//);
      const p = untrustedPayload<Any>(result);
      expect(p).toMatchObject({ title: 'Sample Form.pdf', bytes: PDF.length, content_type: 'application/pdf' });
      expect(p.url).toMatch(/^https:\/\/blobs\.example\.invalid\//);
      expect(p.expires_at).toEqual(expect.any(String));
      expect(p.path).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

});

describe('band_list_files', () => {
  it("lists the band's files (newest first) with the ids to download them, paging with next_cursor", async () => {
    const env = fixture('files') as Any;
    env.result_data.paging.next_params = { after: '100001', limit: '2', band_no: '9' };
    const { result, sent } = await call('band_list_files', { band_no: 9, limit: 2 }, [env]);
    expect(sent[0]!.path).toBe('/v2.0.1/get_files');
    expect(sent[0]!.query.get('band_no')).toBe('9');
    expect(sent[0]!.query.get('limit')).toBe('2');
    const p = untrustedPayload<Any>(result);
    expect(p.files[0]).toEqual({
      file_id: 100002,
      title: 'sample file_name 1.pdf',
      extension: 'pdf',
      file_size: 1000,
      post_no: 8,
      author: 'sample name 2',
      created_at: new Date(1794000000000).toISOString(),
    });
    expect(p.files[1]).toMatchObject({ file_id: 100001, origin: 'post_comment', comment_id: 4, restricted: true });
    expect(p.next_cursor).toBe(encodeCursor({ after: '100001', limit: '2', band_no: '9' }));

    const next = await call('band_list_files', { band_no: 9, cursor: p.next_cursor, view: 'full' }, [fixture('files')]);
    expect(next.sent[0]!.query.get('after')).toBe('100001');
    expect(untrustedPayload<Any>(next.result).items[0].author.member_key).toBe('sample member_key 3');
    const empty = await call('band_list_files', { band_no: 9 }, [ok({})]);
    expect(untrustedPayload(empty.result)).toEqual({ files: [] });
  });
});
