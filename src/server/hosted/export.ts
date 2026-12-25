import { closeSync, existsSync, mkdtempSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import { AUTH_DB_FILENAME } from '../auth/store.ts';

const BLOCK = 512;

function tarHeader(name: string, size: number, mtimeMs: number): Buffer {
  const header = Buffer.alloc(BLOCK);
  const octal = (value: number, length: number) => `${value.toString(8).padStart(length - 1, '0')}\0`;
  header.write(name, 0, 100);
  header.write(octal(0o600, 8), 100);
  header.write(octal(1000, 8), 108);
  header.write(octal(1000, 8), 116);
  header.write(octal(size, 12), 124);
  header.write(octal(Math.floor(mtimeMs / 1000), 12), 136);
  header.write(' '.repeat(8), 148);
  header.write('0', 156);
  header.write('ustar\x0000', 257, 'latin1');
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
}

function* tar(files: { name: string; path: string }[], now: number): Generator<Buffer> {
  for (const { name, path } of files) {
    const { size } = statSync(path);
    yield tarHeader(name, size, now);
    const fd = openSync(path, 'r');
    try {
      for (;;) {
        const chunk = Buffer.alloc(256 * 1024);
        const read = readSync(fd, chunk);
        if (read === 0) break;
        yield chunk.subarray(0, read);
      }
    } finally {
      closeSync(fd);
    }
    if (size % BLOCK !== 0) yield Buffer.alloc(BLOCK - (size % BLOCK));
  }
  yield Buffer.alloc(BLOCK * 2);
}

/**
 * Everything Vroom holds about the owner, laid out like a self-hosted install so it can be dropped
 * into one: consistent copies of both databases. Tesla tokens are not part of it.
 */
export function exportArchive(options: { dataDir: string; historyDb: string; now: number }): Readable {
  const tmp = mkdtempSync(join(options.dataDir, 'export-'));
  const clean = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const files = [
      { name: 'data/history/vehicle.db', source: options.historyDb },
      { name: `data/vroom/${AUTH_DB_FILENAME}`, source: join(options.dataDir, AUTH_DB_FILENAME) },
    ]
      .filter(({ source }) => existsSync(source))
      .map(({ name, source }, i) => {
        const path = join(tmp, `${i}.db`);
        const db = new DatabaseSync(source, { timeout: 5000 });
        try {
          db.prepare('VACUUM INTO ?').run(path);
        } finally {
          db.close();
        }
        return { name, path };
      });
    const source = Readable.from(tar(files, options.now));
    const gzip = createGzip();
    source.on('error', (err) => gzip.destroy(err));
    gzip.on('close', () => {
      source.destroy();
      clean();
    });
    return source.pipe(gzip);
  } catch (err) {
    clean();
    throw err;
  }
}
