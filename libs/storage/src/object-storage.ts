import type { Readable } from 'node:stream';

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

export interface CreateMultipartUploadInput {
  key: string;
  contentType: string;
  cacheControl?: string;
}

export interface SignUploadPartInput {
  key: string;
  uploadId: string;
  partNumber: number;
  expiresInSeconds: number;
}

export interface CompleteMultipartUploadInput {
  key: string;
  uploadId: string;
  parts: UploadedPart[];
}

export interface PutObjectInput {
  key: string;
  body: Uint8Array;
  contentType: string;
  cacheControl?: string;
}

/** S3 yêu cầu mỗi phần (trừ phần cuối) từ 5 MB. */
export const MIN_PART_SIZE_BYTES = 5 * 1024 * 1024;
export const DEFAULT_STREAM_PART_SIZE_BYTES = 8 * 1024 * 1024;

export interface UploadStreamInput {
  key: string;
  /** Đọc dần; hàm chỉ đọc tiếp khi phần trước đã gửi, nên RAM giữ tối đa vài phần. */
  body: AsyncIterable<Uint8Array | string>;
  contentType: string;
  contentEncoding?: string;
  /** Không nhỏ hơn MIN_PART_SIZE_BYTES. Mặc định 8 MB. */
  partSizeBytes?: number;
}

export interface UploadStreamResult {
  bytes: number;
}

export interface GetDownloadUrlInput {
  key: string;
  expiresInSeconds: number;
  /** Tên file trình duyệt lưu xuống. */
  fileName: string;
}

/**
 * Code nghiệp vụ chỉ phụ thuộc interface này, để test chạy bằng bộ nhớ mà không cần mạng.
 * Mọi tham số `key` là khoá đầy đủ, lấy từ resolveKey, và là giá trị lưu trong database.
 */
export interface ObjectStorage {
  /** Thêm tiền tố môi trường (ví dụ dev/phong/) vào khoá tương đối. */
  resolveKey(relativeKey: string): string;
  getCdnUrl(key: string): string;
  /** Trả về uploadId. */
  createMultipartUpload(input: CreateMultipartUploadInput): Promise<string>;
  signUploadPart(input: SignUploadPartInput): Promise<string>;
  /**
   * @throws {UploadExpiredError} phiên upload không còn trên kho.
   * @throws {UploadIncompleteError} thiếu phần hoặc ETag không khớp.
   */
  completeMultipartUpload(input: CompleteMultipartUploadInput): Promise<void>;
  /** @throws {ObjectNotFoundError} */
  getObjectSizeBytes(key: string): Promise<number>;
  /** @throws {ObjectNotFoundError} */
  getObject(key: string): Promise<Readable>;
  putObject(input: PutObjectInput): Promise<void>;
  /**
   * Ghi file do server tạo ra theo dòng chảy (nhiều phần), không cần biết trước kích thước.
   * Lỗi giữa chừng thì huỷ phần đã gửi, không để lại file dở.
   */
  uploadStream(input: UploadStreamInput): Promise<UploadStreamResult>;
  /** Link ký sẵn để tải một file riêng tư, có tên file khi lưu. */
  getDownloadUrl(input: GetDownloadUrlInput): Promise<string>;
  /** Không có file thì coi như đã xoá. */
  deleteObject(key: string): Promise<void>;
}

/** Gom các đoạn của dòng chảy thành từng phần đúng kích thước; phần cuối có thể nhỏ hơn. */
export async function* chunkIntoParts(
  body: AsyncIterable<Uint8Array | string>,
  partSizeBytes: number,
): AsyncGenerator<Buffer> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  for await (const chunk of body) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    pending.push(buffer);
    pendingBytes += buffer.byteLength;
    while (pendingBytes >= partSizeBytes) {
      const joined = Buffer.concat(pending, pendingBytes);
      yield joined.subarray(0, partSizeBytes);
      const rest = joined.subarray(partSizeBytes);
      pending = rest.byteLength > 0 ? [rest] : [];
      pendingBytes = rest.byteLength;
    }
  }
  if (pendingBytes > 0) yield Buffer.concat(pending, pendingBytes);
}

export class UploadExpiredError extends Error {
  override readonly name = 'UploadExpiredError';
}

export class UploadIncompleteError extends Error {
  override readonly name = 'UploadIncompleteError';
}

export class ObjectNotFoundError extends Error {
  override readonly name = 'ObjectNotFoundError';
}

export function joinKeyPrefix(keyPrefix: string, relativeKey: string): string {
  const prefix = keyPrefix.replace(/\/+$/, '');
  const key = relativeKey.replace(/^\/+/, '');
  return prefix ? `${prefix}/${key}` : key;
}

export function buildCdnUrl(cdnBaseUrl: string, key: string): string {
  return `${cdnBaseUrl.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`;
}
