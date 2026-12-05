import { describe, expect, it } from 'vitest';
import { McpToolError, isoDateInZone, shiftIsoDate } from '@chrischall/mcp-utils';
import {
  compactAttachments,
  compactFile,
  authorName,
  decodeCursor,
  encodeCursor,
  isoTime,
  normalizeTimes,
  prune,
  stripMarkup,
} from '../src/tools/shared.js';

describe('isoTime', () => {
  it('renders epoch ms as ISO; anything else is undefined', () => {
    expect(isoTime(1_794_000_000_000)).toBe(new Date(1_794_000_000_000).toISOString());
    expect(isoTime(0)).toBeUndefined();
    expect(isoTime('2026-01-01')).toBeUndefined();
    expect(isoTime(undefined)).toBeUndefined();
  });
});

describe('normalizeTimes', () => {
  it('rewrites every epoch-ms *_at value to ISO, deeply, and leaves the rest', () => {
    const out = normalizeTimes({
      created_at: 1_794_000_000_000,
      participated_at: 1, // not an epoch-ms timestamp
      start_at: '20261101', // strings stay
      nested: [{ updated_at: 1_794_003_600_000, n: 5 }],
      name: 'x',
      nil: null,
    });
    expect(out).toEqual({
      created_at: new Date(1_794_000_000_000).toISOString(),
      participated_at: 1,
      start_at: '20261101',
      nested: [{ updated_at: new Date(1_794_003_600_000).toISOString(), n: 5 }],
      name: 'x',
      nil: null,
    });
  });
});

describe('stripMarkup', () => {
  it('drops BAND inline tags but keeps their text', () => {
    expect(stripMarkup('Hi <band:refer user_no="1">Sam</band:refer>, see <band:hashtag>game</band:hashtag>!')).toBe(
      'Hi Sam, see game!',
    );
  });
  it('turns <br> into newlines, decodes the basic entities, and trims', () => {
    expect(stripMarkup('  a<br>b<br/>c &amp; d &lt;e&gt; &quot;f&quot; &#39;g&#39;  ')).toBe('a\nb\nc & d <e> "f" \'g\'');
  });
  it('passes non-strings through as undefined', () => {
    expect(stripMarkup(undefined)).toBeUndefined();
    expect(stripMarkup(3)).toBeUndefined();
  });
});

describe('cursor', () => {
  it('round-trips BAND paging params', () => {
    const params = { after: '123', limit: '20', band_no: '9' };
    expect(decodeCursor(encodeCursor(params)!)).toEqual(params);
    // non-string values come back as their JSON text (BAND reads them as query strings)
    expect(decodeCursor(encodeCursor({ n: 5, o: { a: 1 } })!)).toEqual({ n: '5', o: '{"a":1}' });
  });
  it('no next page → no cursor', () => {
    expect(encodeCursor(null)).toBeUndefined();
    expect(encodeCursor(undefined)).toBeUndefined();
  });
  it('a garbled cursor is an actionable error', () => {
    for (const bad of ['%%%', Buffer.from('[1,2]').toString('base64url'), Buffer.from('"s"').toString('base64url')]) {
      expect(() => decodeCursor(bad)).toThrow(McpToolError);
    }
  });
});

// The calendar-date behaviour band_list_events relies on, pinned against the
// mcp-utils helpers it now uses.
describe('dates', () => {
  it('isoDateInZone is the calendar date in the zone', () => {
    const at = Date.UTC(2026, 10, 11, 3, 0); // 03:00Z = 22:00 previous day in New York
    expect(isoDateInZone(new Date(at), 'America/New_York')).toBe('2026-11-10');
    expect(isoDateInZone(new Date(at), 'UTC')).toBe('2026-11-11');
  });
  it('shiftIsoDate adds days across month/year ends', () => {
    expect(shiftIsoDate('2026-12-15', 60)).toBe('2027-02-13');
  });
});

describe('small projections', () => {
  it('authorName, prune', () => {
    expect(authorName({ name: 'A' })).toBe('A');
    expect(authorName(undefined)).toBeUndefined();
    expect(prune({ a: 1, b: undefined, c: null, d: false, e: 0 })).toEqual({ a: 1, d: false, e: 0 });
  });
});

describe('compactFile', () => {
  it('keeps the download handle and the metadata, by either id key', () => {
    expect(compactFile({ id: 7, title: 'a.pdf', extension: 'pdf', file_size: 10, is_restricted: false, origin: 'post' })).toEqual({
      file_id: 7,
      title: 'a.pdf',
      extension: 'pdf',
      file_size: 10,
    });
    // get_files spells it file_id / file_name
    expect(compactFile({ file_id: 8, file_name: 'b.doc', extension: 'doc' })).toEqual({ file_id: 8, title: 'b.doc', extension: 'doc' });
  });

  it('flags a restricted file and shows a real expiry, but not the never-expires sentinel', () => {
    expect(compactFile({ id: 1, title: 'x', is_restricted: true, expires_at: '2026-12-01T00:00:00.000Z' })).toEqual({
      file_id: 1,
      title: 'x',
      restricted: true,
      expires_at: '2026-12-01T00:00:00.000Z',
    });
    expect(compactFile({ id: 1, title: 'x', expires_at: 2_147_483_647_000 })).toEqual({ file_id: 1, title: 'x' });
    expect(compactFile({ id: 1, title: 'x', expires_at: new Date(2_147_483_647_000).toISOString() })).toEqual({ file_id: 1, title: 'x' });
    expect(compactFile({ id: 1, title: 'x', expires_at: 1_794_000_000_000 })).toEqual({
      file_id: 1,
      title: 'x',
      expires_at: new Date(1_794_000_000_000).toISOString(),
    });
  });
});

describe('compactAttachments', () => {
  it('lists files and photos from the feed shape (arrays); every kind keeps its count', () => {
    expect(
      compactAttachments({
        file: [{ id: 1, title: 'a.pdf', extension: 'pdf', file_size: 3 }],
        photo: [{ photo_no: 11, photo_url: 'https://example.invalid/p.jpg', width: 1 }, { photo_no: 12 }],
        video: [{}],
        dropbox_file: [],
      }),
    ).toEqual({
      file: 1,
      files: [{ file_id: 1, title: 'a.pdf', extension: 'pdf', file_size: 3 }],
      photo: 2,
      photos: [{ photo_no: 11, url: 'https://example.invalid/p.jpg' }, { photo_no: 12 }],
      video: 1,
    });
  });

  it('reads the get_post shape (objects keyed by id) too', () => {
    expect(compactAttachments({ file: { 5: { id: 5, title: 'b' } }, photo: {}, external_file: { x: {} } })).toEqual({
      file: 1,
      files: [{ file_id: 5, title: 'b' }],
      external_file: 1,
    });
  });

  it('nothing attached → undefined; junk entries are skipped', () => {
    expect(compactAttachments({ video: [] })).toBeUndefined();
    expect(compactAttachments(undefined)).toBeUndefined();
    expect(compactAttachments({ file: [null, 'x'], photo: 3 })).toBeUndefined();
  });
});
