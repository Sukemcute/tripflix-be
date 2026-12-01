import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  UploadPartCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { InMemoryObjectStorage } from './in-memory-object-storage.js';
import { MIN_PART_SIZE_BYTES, chunkIntoParts } from './object-storage.js';
import { S3ObjectStorage } from './s3-object-storage.js';

const MB = 1024 * 1024;

function storageWith(send: (command: unknown) => Promise<unknown>): S3ObjectStorage {
  return new S3ObjectStorage({
    region: 'ap-southeast-1',
    bucket: 'tripflix-media-test',
    keyPrefix: 'dev/test/',
    cdnBaseUrl: 'https://cdn.test',
    client: { send } as unknown as S3Client,
  });
}

/** Dòng chảy gồm `count` đoạn, mỗi đoạn `size` byte. */
const chunks = (count: number, size: number) =>
  Readable.from(Array.from({ length: count }, (_, i) => Buffer.alloc(size, i % 256)));

async function collect(iterable: AsyncIterable<Buffer>): Promise<number[]> {
  const sizes: number[] = [];
  for await (const part of iterable) sizes.push(part.byteLength);
  return sizes;
}

describe('chunkIntoParts', () => {
  it('gom đoạn nhỏ thành phần đúng kích thước, phần cuối nhỏ hơn', async () => {
    expect(await collect(chunkIntoParts(chunks(7, 3), 5))).toEqual([5, 5, 5, 5, 1]);
  });

  it('cắt đoạn lớn hơn một phần', async () => {
    expect(await collect(chunkIntoParts(chunks(1, 12), 5))).toEqual([5, 5, 2]);
  });

  it('dòng chảy rỗng thì không có phần nào', async () => {
    expect(await collect(chunkIntoParts(chunks(0, 1), 5))).toEqual([]);
  });

  it('giữ nguyên nội dung', async () => {
    const parts: Buffer[] = [];
    for await (const part of chunkIntoParts(Readable.from(['ab', 'cdef', 'g']), 3)) parts.push(part);
    expect(Buffer.concat(parts).toString()).toBe('abcdefg');
  });
});

describe('S3ObjectStorage.uploadStream', () => {
  it('file nhỏ hơn một phần: PutObject một lần, có Content-Encoding', async () => {
    const send = vi.fn().mockResolvedValue({});
    const result = await storageWith(send).uploadStream({
      key: 'dev/test/exports/a.csv.gz',
      body: chunks(3, 1024),
      contentType: 'text/csv',
      contentEncoding: 'gzip',
    });

    expect(result).toEqual({ bytes: 3072 });
    expect(send).toHaveBeenCalledTimes(1);
    const command = send.mock.calls[0]![0] as PutObjectCommand;
    expect(command).toBeInstanceOf(PutObjectCommand);
    expect(command.input).toMatchObject({ ContentType: 'text/csv', ContentEncoding: 'gzip' });
  });

  it('file lớn: multipart, các phần đủ 5 MB trừ phần cuối, hoàn tất theo thứ tự phần', async () => {
    const sentParts: { number: number; bytes: number }[] = [];
    const send = vi.fn((command: unknown) => {
      if (command instanceof CreateMultipartUploadCommand) return Promise.resolve({ UploadId: 'up-1' });
      if (command instanceof UploadPartCommand) {
        const { PartNumber, Body } = command.input;
        sentParts.push({ number: PartNumber!, bytes: (Body as Buffer).byteLength });
        return Promise.resolve({ ETag: `"e${PartNumber}"` });
      }
      return Promise.resolve({});
    });

    const result = await storageWith(send).uploadStream({
      key: 'dev/test/exports/b.csv.gz',
      body: chunks(12, MB),
      contentType: 'text/csv',
      partSizeBytes: MIN_PART_SIZE_BYTES,
    });

    expect(result.bytes).toBe(12 * MB);
    expect(sentParts.map((p) => p.bytes)).toEqual([5 * MB, 5 * MB, 2 * MB]);
    const complete = send.mock.calls.map((c) => c[0]).find((c) => c instanceof CompleteMultipartUploadCommand) as
      | CompleteMultipartUploadCommand
      | undefined;
    expect(complete?.input.MultipartUpload?.Parts).toEqual([
      { PartNumber: 1, ETag: '"e1"' },
      { PartNumber: 2, ETag: '"e2"' },
      { PartNumber: 3, ETag: '"e3"' },
    ]);
  });

  it('dòng chảy lỗi giữa chừng: huỷ multipart, không hoàn tất, ném lỗi gốc', async () => {
    const send = vi.fn((command: unknown) => {
      if (command instanceof CreateMultipartUploadCommand) return Promise.resolve({ UploadId: 'up-2' });
      if (command instanceof UploadPartCommand) return Promise.resolve({ ETag: '"e"' });
      return Promise.resolve({});
    });
    async function* failing() {
      yield Buffer.alloc(6 * MB);
      throw new Error('database mất kết nối');
    }

    await expect(
      storageWith(send).uploadStream({
        key: 'dev/test/exports/c.csv.gz',
        body: failing(),
        contentType: 'text/csv',
        partSizeBytes: MIN_PART_SIZE_BYTES,
      }),
    ).rejects.toThrow('database mất kết nối');

    const commands = send.mock.calls.map((c) => c[0]);
    expect(commands.some((c) => c instanceof AbortMultipartUploadCommand)).toBe(true);
    expect(commands.some((c) => c instanceof CompleteMultipartUploadCommand)).toBe(false);
  });

  it('từ chối kích thước phần dưới 5 MB', async () => {
    await expect(
      storageWith(vi.fn()).uploadStream({ key: 'k', body: chunks(1, 1), contentType: 'text/csv', partSizeBytes: MB }),
    ).rejects.toThrow('partSizeBytes');
  });
});

describe('S3ObjectStorage link tải và xoá', () => {
  it('link tải ký sẵn có hạn và tên file khi lưu', async () => {
    vi.stubEnv('AWS_ACCESS_KEY_ID', 'test-key');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'test-value');
    const storage = new S3ObjectStorage({
      region: 'ap-southeast-1',
      bucket: 'tripflix-media-test',
      keyPrefix: 'dev/test/',
      cdnBaseUrl: 'https://cdn.test',
    });

    const url = new URL(
      await storage.getDownloadUrl({ key: 'dev/test/exports/d.csv.gz', expiresInSeconds: 900, fileName: 'phễu đặt chỗ.csv.gz' }),
    );

    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    const disposition = url.searchParams.get('response-content-disposition') ?? '';
    expect(disposition).toContain('attachment');
    expect(disposition).toContain("filename*=UTF-8''");
    vi.unstubAllEnvs();
  });

  it('xoá gửi DeleteObject', async () => {
    const send = vi.fn().mockResolvedValue({});
    await storageWith(send).deleteObject('dev/test/exports/e.csv.gz');
    expect(send.mock.calls[0]![0]).toBeInstanceOf(DeleteObjectCommand);
  });
});

describe('InMemoryObjectStorage ghi theo dòng chảy', () => {
  it('ghi, tạo link, xoá', async () => {
    const storage = new InMemoryObjectStorage({ keyPrefix: 'dev/test/' });
    const key = storage.resolveKey('exports/f.csv');

    expect(await storage.uploadStream({ key, body: Readable.from(['a,b\n', '1,2\n']), contentType: 'text/csv' })).toEqual({
      bytes: 8,
    });
    expect(Buffer.from(storage.getStoredObjectForTest(key)!.body).toString()).toBe('a,b\n1,2\n');
    expect(await storage.getDownloadUrl({ key, expiresInSeconds: 60, fileName: 'f.csv' })).toContain(key);

    await storage.deleteObject(key);
    expect(storage.getStoredObjectForTest(key)).toBeUndefined();
  });

  it('dòng chảy lỗi thì không để lại file', async () => {
    const storage = new InMemoryObjectStorage();
    async function* failing() {
      yield 'a,b\n';
      throw new Error('lỗi');
    }
    await expect(storage.uploadStream({ key: 'g.csv', body: failing(), contentType: 'text/csv' })).rejects.toThrow('lỗi');
    expect(storage.getStoredObjectForTest('g.csv')).toBeUndefined();
  });
});
