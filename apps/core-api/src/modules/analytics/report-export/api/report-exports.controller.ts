import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpException,
  Inject,
  NotFoundException,
  ConflictException,
  Param,
  ParseUUIDPipe,
  Post,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '@tripflix/auth';
import { Idempotent } from '@tripflix/idempotency';
import { ExportNotFoundError, ExportNotReadyError, ExportQueries } from '../application/export-queries.use-cases.js';
import type { ReportExportRecord } from '../application/ports.js';
import { ExportRejectedError, RequestExportUseCase } from '../application/request-export.use-case.js';
import {
  EXPORT_KINDS,
  EXPORT_STATUSES,
  InvalidExportRequestError,
  RequestExportBodySchema,
  SYNTHETIC_MAX_ROWS,
} from '../domain/report-export.js';

class RequestExportBodyDto {
  @ApiProperty({ enum: EXPORT_KINDS, example: 'booking_funnel', description: 'synthetic chỉ dùng khi đo tải' })
  kind!: (typeof EXPORT_KINDS)[number];
  @ApiProperty({ required: false, example: '2026-11-01', description: 'Ngày giờ Việt Nam. Mặc định 7 ngày tới to' })
  from?: string;
  @ApiProperty({ required: false, example: '2026-11-30', description: 'Ngày giờ Việt Nam, gồm cả ngày này. Mặc định hôm nay' })
  to?: string;
  @ApiProperty({ required: false, example: 100_000, maximum: SYNTHETIC_MAX_ROWS, description: 'Chỉ loại synthetic' })
  rows?: number;
}

class ExportParamsDto {
  @ApiProperty({ type: String, nullable: true, example: '2026-11-01' }) from!: string | null;
  @ApiProperty({ type: String, nullable: true, example: '2026-11-30' }) to!: string | null;
  @ApiProperty({ type: Number, nullable: true, description: 'Số dòng (synthetic)' }) rows!: number | null;
}

export class ReportExportDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: EXPORT_KINDS }) kind!: string;
  @ApiProperty({ type: ExportParamsDto }) params!: ExportParamsDto;
  @ApiProperty({ enum: EXPORT_STATUSES }) status!: string;
  @ApiProperty({ description: 'Số lần đã chạy (gồm lần đang chạy)' }) attempts!: number;
  @ApiProperty({ description: 'Số dòng đã ghi' }) progressRows!: number;
  @ApiProperty({ type: Number, nullable: true, description: 'Tổng số dòng nếu biết trước' }) expectedRows!: number | null;
  @ApiProperty({ type: Number, nullable: true }) rowCount!: number | null;
  @ApiProperty() fileName!: string;
  @ApiProperty({ type: Number, nullable: true, description: 'Dung lượng nén (byte)' }) fileBytes!: number | null;
  @ApiProperty({ type: String, nullable: true, description: 'Lỗi lần chạy gần nhất' }) error!: string | null;
  @ApiProperty() createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) startedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) finishedAt!: string | null;
  @ApiProperty({ type: String, nullable: true, description: 'Sau thời điểm này file bị xoá' }) expiresAt!: string | null;
}

class RequestExportResponseDto {
  @ApiProperty({ type: ReportExportDto }) export!: ReportExportDto;
  @ApiProperty({ description: 'true: dùng chung file với yêu cầu trước, không tạo job mới' }) deduplicated!: boolean;
}

class ReportExportListDto {
  @ApiProperty({ type: [ReportExportDto], description: 'Tối đa 50 file mới nhất' }) items!: ReportExportDto[];
}

class ExportDownloadDto {
  @ApiProperty({ description: 'Link S3 ký sẵn' }) url!: string;
  @ApiProperty() expiresAt!: string;
}

const iso = (value: Date | null) => (value ? value.toISOString() : null);

function toDto(record: ReportExportRecord): ReportExportDto {
  const params = record.params;
  return {
    id: record.id,
    kind: record.kind,
    params: {
      from: 'from' in params ? params.from : null,
      to: 'to' in params ? params.to : null,
      rows: 'rows' in params ? params.rows : null,
    },
    status: record.status,
    attempts: record.attempts,
    progressRows: record.progressRows,
    expectedRows: record.expectedRows,
    rowCount: record.rowCount,
    fileName: record.fileName,
    fileBytes: record.fileBytes,
    error: record.error,
    createdAt: record.createdAt.toISOString(),
    startedAt: iso(record.startedAt),
    finishedAt: iso(record.finishedAt),
    expiresAt: iso(record.expiresAt),
  };
}

/** Xuất báo cáo chạy nền (TF123). Chỉ superadmin. */
@ApiTags('analytics')
@ApiBearerAuth()
@Controller('analytics/exports')
@Roles('superadmin')
export class ReportExportsController {
  constructor(
    @Inject(RequestExportUseCase) private readonly requestExport: RequestExportUseCase,
    @Inject(ExportQueries) private readonly queries: ExportQueries,
  ) {}

  @Post()
  @HttpCode(202)
  @Idempotent()
  @ApiOperation({
    summary: 'Xin xuất một file báo cáo; trả ngay, file tạo ở nền',
    description:
      'Cùng loại và cùng khoảng ngày với yêu cầu đang chạy (hoặc file vừa xong) thì dùng chung, không tạo job mới. ' +
      'Hàng đợi đầy trả 503, có quá nhiều file chưa xong trả 429; cả hai kèm header Retry-After.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiBody({ type: RequestExportBodyDto })
  @ApiAcceptedResponse({ type: RequestExportResponseDto })
  @ApiBadRequestResponse({ description: 'Tham số sai, quá 90 ngày, hoặc synthetic chưa bật' })
  @ApiResponse({ status: 429, description: 'Bạn có quá nhiều file chưa xuất xong' })
  @ApiResponse({ status: 503, description: 'Hàng đợi xuất đầy' })
  async request(
    @CurrentUser() user: AuthUser,
    @Body() rawBody: unknown,
    @Res({ passthrough: true }) res: { setHeader(name: string, value: string): void },
  ): Promise<RequestExportResponseDto> {
    const parsed = RequestExportBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Dữ liệu gửi lên không hợp lệ',
        errors: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      });
    }
    try {
      const result = await this.requestExport.request(user.userId, parsed.data);
      return { export: toDto(result.export), deduplicated: result.isDeduplicated };
    } catch (err) {
      if (err instanceof InvalidExportRequestError) throw new BadRequestException(err.message);
      if (err instanceof ExportRejectedError) {
        res.setHeader('Retry-After', String(err.retryAfterSeconds));
        throw new HttpException(
          { message: err.message, reason: err.reason, retryAfterSeconds: err.retryAfterSeconds },
          err.reason === 'queue_full' ? 503 : 429,
        );
      }
      throw err;
    }
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'File xuất của tôi, mới nhất trước' })
  @ApiOkResponse({ type: ReportExportListDto })
  async list(@CurrentUser() user: AuthUser): Promise<ReportExportListDto> {
    return { items: (await this.queries.list(user.userId)).map(toDto) };
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Trạng thái và tiến độ một file xuất' })
  @ApiOkResponse({ type: ReportExportDto })
  @ApiNotFoundResponse({ description: 'Không có, hoặc không phải file mình xin' })
  async get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string): Promise<ReportExportDto> {
    try {
      return toDto(await this.queries.get(id, user.userId));
    } catch (err) {
      if (err instanceof ExportNotFoundError) throw new NotFoundException(err.message);
      throw err;
    }
  }

  @Get(':id/download')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Link tải file (S3 ký sẵn, 15 phút)' })
  @ApiOkResponse({ type: ExportDownloadDto })
  @ApiNotFoundResponse({ description: 'Không có, hoặc không phải file mình xin' })
  @ApiConflictResponse({ description: 'File chưa xong, lỗi, hoặc đã hết hạn' })
  async download(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string): Promise<ExportDownloadDto> {
    try {
      const link = await this.queries.downloadUrl(id, user.userId);
      return { url: link.url, expiresAt: link.expiresAt.toISOString() };
    } catch (err) {
      if (err instanceof ExportNotFoundError) throw new NotFoundException(err.message);
      if (err instanceof ExportNotReadyError) throw new ConflictException(err.message);
      throw err;
    }
  }
}
