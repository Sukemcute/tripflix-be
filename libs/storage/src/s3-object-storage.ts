import { Readable } from 'node:stream';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  DEFAULT_STREAM_PART_SIZE_BYTES,
  MIN_PART_SIZE_BYTES,
  ObjectNotFoundError,
  UploadExpiredError,
  UploadIncompleteError,
  buildCdnUrl,
  chunkIntoParts,
  joinKeyPrefix,
  type CompleteMultipartUploadInput,
  type CreateMultipartUploadInput,
  type GetDownloadUrlInput,
  type ObjectStorage,
  type PutObjectInput,
  type SignUploadPartInput,
  type UploadStreamInput,
  type UploadStreamResult,
} from './object-storage.js';

const UPLOAD_EXPIRED_ERROR_NAMES = new Set(['NoSuchUpload']);
const UPLOAD_INCOMPLETE_ERROR_NAMES = new Set(['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall']);
const OBJECT_NOT_FOUND_ERROR_NAMES = new Set(['NoSuchKey', 'NotFound']);
/** Số phần gửi cùng lúc khi ghi theo dòng chảy: RAM giữ tối đa chừng này phần cộng một phần đang gom. */
const MAX_PARTS_IN_FLIGHT = 2;

export interface S3ObjectStorageOptions {
  region: string;
  bucket: string;
  /** Ví dụ dev/phong/ ở dev; để trống ở production. */
  keyPrefix: string;
  cdnBaseUrl: string;
  /** Không truyền thì tự tạo client, lấy key từ biến môi trường AWS_*. */
  client?: S3Client;
}

export function createS3Client(region: string): S3Client {
  // Mặc định SDK gắn checksum CRC32 vào link ký sẵn. App tải lên không gửi được checksum đó nên S3 sẽ từ chối.
  return new S3Client({
    region,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}

function hasErrorName(error: unknown, names: Set<string>): boolean {
  return error instanceof Error && names.has(error.name);
}

export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly keyPrefix: string;
  private readonly cdnBaseUrl: string;

  constructor(options: S3ObjectStorageOptions) {
    this.client = options.client ?? createS3Client(options.region);
    this.bucket = options.bucket;
    this.keyPrefix = options.keyPrefix;
    this.cdnBaseUrl = options.cdnBaseUrl;
  }

  resolveKey(relativeKey: string): string {
    return joinKeyPrefix(this.keyPrefix, relativeKey);
  }

  getCdnUrl(key: string): string {
    return buildCdnUrl(this.cdnBaseUrl, key);
  }

  async createMultipartUpload({ key, contentType, cacheControl }: CreateMultipartUploadInput): Promise<string> {
    const response = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
    if (!response.UploadId) throw new Error(`S3 không trả về UploadId cho ${key}`);
    return response.UploadId;
  }

  signUploadPart({ key, uploadId, partNumber, expiresInSeconds }: SignUploadPartInput): Promise<string> {
    return getSignedUrl(
      this.client,
      new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber }),
      { expiresIn: expiresInSeconds },
    );
  }

  async completeMultipartUpload({ key, uploadId, parts }: CompleteMultipartUploadInput): Promise<void> {
    const sortedParts = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: sortedParts.map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
        }),
      );
    } catch (error) {
      if (hasErrorName(error, UPLOAD_EXPIRED_ERROR_NAMES)) {
        throw new UploadExpiredError(`Phiên upload của ${key} không còn trên S3`, { cause: error });
      }
      if (hasErrorName(error, UPLOAD_INCOMPLETE_ERROR_NAMES)) {
        throw new UploadIncompleteError(`Danh sách phần của ${key} không khớp`, { cause: error });
      }
      throw error;
    }
  }

  async getObjectSizeBytes(key: string): Promise<number> {
    try {
      const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      if (response.ContentLength === undefined) throw new Error(`S3 không trả về dung lượng của ${key}`);
      return response.ContentLength;
    } catch (error) {
      if (hasErrorName(error, OBJECT_NOT_FOUND_ERROR_NAMES)) {
        throw new ObjectNotFoundError(`Không thấy ${key} trên S3`, { cause: error });
      }
      throw error;
    }
  }

  async getObject(key: string): Promise<Readable> {
    try {
      const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      if (!(response.Body instanceof Readable)) throw new Error(`S3 không trả về nội dung của ${key}`);
      return response.Body;
    } catch (error) {
      if (hasErrorName(error, OBJECT_NOT_FOUND_ERROR_NAMES)) {
        throw new ObjectNotFoundError(`Không thấy ${key} trên S3`, { cause: error });
      }
      throw error;
    }
  }

  /**
   * File nhỏ hơn một phần thì PutObject một lần. Lớn hơn thì multipart, tối đa MAX_PARTS_IN_FLIGHT phần gửi cùng lúc;
   * vòng đọc chờ khi đủ số phần đang gửi, nên dòng chảy phía trước tự chậm lại (backpressure).
   */
  async uploadStream({
    key,
    body,
    contentType,
    contentEncoding,
    partSizeBytes = DEFAULT_STREAM_PART_SIZE_BYTES,
  }: UploadStreamInput): Promise<UploadStreamResult> {
    if (partSizeBytes < MIN_PART_SIZE_BYTES) throw new Error(`partSizeBytes phải từ ${MIN_PART_SIZE_BYTES}`);
    const parts = chunkIntoParts(body, partSizeBytes)[Symbol.asyncIterator]();
    const first = await parts.next();
    if (first.done || first.value.byteLength < partSizeBytes) {
      const single = first.done ? Buffer.alloc(0) : first.value;
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: single,
          ContentType: contentType,
          ContentEncoding: contentEncoding,
        }),
      );
      return { bytes: single.byteLength };
    }

    const created = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
        ContentEncoding: contentEncoding,
      }),
    );
    const uploadId = created.UploadId;
    if (!uploadId) throw new Error(`S3 không trả về UploadId cho ${key}`);

    const done: { PartNumber: number; ETag: string }[] = [];
    const inFlight = new Set<Promise<void>>();
    let bytes = 0;
    let partNumber = 0;
    const sendPart = (body: Buffer) => {
      const number = ++partNumber;
      bytes += body.byteLength;
      const task = this.client
        .send(new UploadPartCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: number, Body: body }))
        .then((response) => {
          if (!response.ETag) throw new Error(`S3 không trả về ETag cho phần ${number} của ${key}`);
          done.push({ PartNumber: number, ETag: response.ETag });
        })
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
    };

    try {
      sendPart(first.value);
      for (let next = await parts.next(); !next.done; next = await parts.next()) {
        if (inFlight.size >= MAX_PARTS_IN_FLIGHT) await Promise.race(inFlight);
        sendPart(next.value);
      }
      await Promise.all(inFlight);
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: [...done].sort((a, b) => a.PartNumber - b.PartNumber) },
        }),
      );
      return { bytes };
    } catch (error) {
      // Đợi các phần đang gửi dừng hẳn rồi mới huỷ, không thì phần đến sau lại tạo ra dữ liệu mồ côi.
      await Promise.allSettled(inFlight);
      await this.client
        .send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }))
        .catch(() => undefined);
      throw error;
    }
  }

  getDownloadUrl({ key, expiresInSeconds, fileName }: GetDownloadUrlInput): Promise<string> {
    const asciiName = fileName.replace(/[^\w.-]/g, '_');
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  async putObject({ key, body, contentType, cacheControl }: PutObjectInput): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: cacheControl,
      }),
    );
  }
}
