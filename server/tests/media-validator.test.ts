import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { validateStagedMedia } from '../src/services/media-validator';

function makeMkvBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  // EBML magic bytes: 1A 45 DF A3
  buf[0] = 0x1a;
  buf[1] = 0x45;
  buf[2] = 0xdf;
  buf[3] = 0xa3;
  // Add some binary bytes
  buf[4] = 0x9f;
  buf[5] = 0x42;
  buf[6] = 0x86;
  buf[7] = 0x81;
  return buf;
}

function makeMp4Buffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  // ISO BMFF ftyp box: size=20, type='ftyp', brand='isom'
  buf.writeUInt32BE(20, 0);
  buf.write('ftypisom', 4, 'ascii');
  return buf;
}

function makeAviBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(size - 8, 4);
  buf.write('AVI ', 8, 'ascii');
  return buf;
}

function makeTsBuffer(size: number): Buffer {
  const buf = Buffer.alloc(size, 0x00);
  for (let offset = 0; offset < size; offset += 188) {
    buf[offset] = 0x47;
  }
  return buf;
}

describe('Pre-Move Media Completion Validator', () => {
  let stagingDir: string;

  beforeEach(() => {
    stagingDir = mkdtempSync(path.join(tmpdir(), 'bro-watch-validator-'));
  });

  afterEach(() => {
    rmSync(stagingDir, { recursive: true, force: true });
  });

  test('accepts valid MKV, MP4, AVI, and MPEG-TS files meeting size threshold', () => {
    const mkvPath = path.join(stagingDir, 'movie.mkv');
    writeFileSync(mkvPath, makeMkvBuffer(4096));
    const resMkv = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(resMkv.ok).toBe(true);
    if (resMkv.ok) {
      expect(resMkv.filePath).toBe(mkvPath);
      expect(resMkv.sizeBytes).toBe(4096);
    }

    rmSync(mkvPath);
    const mp4Path = path.join(stagingDir, 'clip.mp4');
    writeFileSync(mp4Path, makeMp4Buffer(4096));
    const resMp4 = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(resMp4.ok).toBe(true);

    rmSync(mp4Path);
    const aviPath = path.join(stagingDir, 'retro.avi');
    writeFileSync(aviPath, makeAviBuffer(4096));
    const resAvi = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(resAvi.ok).toBe(true);

    rmSync(aviPath);
    const tsPath = path.join(stagingDir, 'broadcast.ts');
    writeFileSync(tsPath, makeTsBuffer(4096));
    const resTs = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(resTs.ok).toBe(true);
  });

  test('rejects staging directory containing a remaining .aria2 control file', () => {
    writeFileSync(path.join(stagingDir, 'movie.mkv'), makeMkvBuffer(4096));
    writeFileSync(path.join(stagingDir, 'movie.mkv.aria2'), Buffer.from([0x00, 0x01]));

    const res = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INCOMPLETE_ARIA2_CONTROL_FILE');
    }
  });

  test('rejects HTML, JSON, XML, and plain-text error pages disguised with .mkv extension', () => {
    const htmlFile = path.join(stagingDir, 'fake.mkv');
    writeFileSync(
      htmlFile,
      `<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1>${' '.repeat(2048)}</body></html>`,
      'utf8',
    );
    const htmlRes = validateStagedMedia(stagingDir, { minSizeBytes: 512 });
    expect(htmlRes.ok).toBe(false);
    if (!htmlRes.ok) {
      expect(htmlRes.code).toBe('HTML_ERROR_PAGE');
    }

    writeFileSync(
      htmlFile,
      JSON.stringify({ error: 'Stream expired', padding: 'x'.repeat(2048) }),
      'utf8',
    );
    const jsonRes = validateStagedMedia(stagingDir, { minSizeBytes: 512 });
    expect(jsonRes.ok).toBe(false);
    if (!jsonRes.ok) {
      expect(jsonRes.code).toBe('JSON_ERROR_PAYLOAD');
    }

    writeFileSync(
      htmlFile,
      `<?xml version="1.0"?><Error><Code>AccessDenied</Code>${'a'.repeat(2048)}</Error>`,
      'utf8',
    );
    const xmlRes = validateStagedMedia(stagingDir, { minSizeBytes: 512 });
    expect(xmlRes.ok).toBe(false);
    if (!xmlRes.ok) {
      expect(xmlRes.code).toBe('XML_ERROR_PAYLOAD');
    }

    writeFileSync(htmlFile, `Error: file is not ready yet\n${'Retry later\n'.repeat(100)}`, 'utf8');
    const textRes = validateStagedMedia(stagingDir, { minSizeBytes: 512 });
    expect(textRes.ok).toBe(false);
    if (!textRes.ok) {
      expect(textRes.code).toBe('TEXT_ERROR_PAYLOAD');
    }
  });

  test('rejects tiny files, truncated files failing expectedBytes ratio, disallowed extensions, and symlinks', () => {
    // Tiny valid MKV header
    const tinyPath = path.join(stagingDir, 'tiny.mkv');
    writeFileSync(tinyPath, makeMkvBuffer(512));
    const tinyRes = validateStagedMedia(stagingDir, { minSizeBytes: 1024 * 1024 });
    expect(tinyRes.ok).toBe(false);
    if (!tinyRes.ok) {
      expect(tinyRes.code).toBe('FILE_TOO_SMALL');
    }

    // Truncated relative to expectedBytes (e.g. 2 KB when 100 KB expected = 2% < 10%)
    writeFileSync(tinyPath, makeMkvBuffer(2048));
    const ratioRes = validateStagedMedia(stagingDir, {
      minSizeBytes: 1024,
      expectedBytes: 100_000,
    });
    expect(ratioRes.ok).toBe(false);
    if (!ratioRes.ok) {
      expect(ratioRes.code).toBe('TRUNCATED_MEDIA');
    }

    // Disallowed extension
    rmSync(tinyPath);
    writeFileSync(path.join(stagingDir, 'archive.zip'), Buffer.alloc(4096, 0x50));
    const extRes = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(extRes.ok).toBe(false);
    if (!extRes.ok) {
      expect(extRes.code).toBe('DISALLOWED_EXTENSION');
    }

    // Symlink inside staging dir
    rmSync(path.join(stagingDir, 'archive.zip'));
    const externalDir = mkdtempSync(path.join(tmpdir(), 'bro-watch-val-ext-'));
    try {
      const target = path.join(externalDir, 'real.mkv');
      writeFileSync(target, makeMkvBuffer(4096));
      symlinkSync(target, path.join(stagingDir, 'linked.mkv'));
      const symRes = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
      expect(symRes.ok).toBe(false);
      if (!symRes.ok) {
        expect(symRes.code).toBe('SYMLINK_IN_STAGING');
      }
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }
  });

  test('rejects mismatched container magic bytes for media extension', () => {
    // Random non-EBML binary data in a .mkv file
    const badMkv = path.join(stagingDir, 'corrupt.mkv');
    const buf = Buffer.alloc(4096, 0x00);
    buf[0] = 0xff;
    buf[1] = 0xfe;
    buf[2] = 0x01;
    buf[3] = 0x02;
    writeFileSync(badMkv, buf);

    const res = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INVALID_MEDIA_SIGNATURE');
    }

    // Empty staging dir
    rmSync(badMkv);
    mkdirSync(path.join(stagingDir, 'empty-sub'));
    const emptyRes = validateStagedMedia(stagingDir, { minSizeBytes: 1024 });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.code).toBe('NO_STAGED_FILE');
    }
  });
});
