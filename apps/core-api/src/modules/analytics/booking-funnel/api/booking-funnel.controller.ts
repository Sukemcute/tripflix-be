import { BadRequestException, Controller, Get, Header, Inject, Query } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Roles } from '@tripflix/auth';
import { z } from 'zod';
import { BookingFunnelQueries } from '../application/booking-funnel-queries.use-cases.js';
import { BOOKING_FUNNEL_RETENTION_DAYS } from '../domain/booking-funnel.js';

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ngày dạng YYYY-MM-DD');
// Ngày theo giờ Việt Nam như các trang analytics khác: "2026-11-17" là 00:00 ngày 17 ở Việt Nam.
const startOfVnDay = (day: string) => new Date(`${day}T00:00:00+07:00`);
const vnToday = (now: Date) => new Date(now.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

export const BookingFunnelQuerySchema = z
  .object({ from: IsoDateSchema.optional(), to: IsoDateSchema.optional() })
  .transform((q, ctx) => {
    const to = q.to ?? vnToday(new Date());
    const end = new Date(startOfVnDay(to).getTime() + DAY_MS);
    const start = q.from ? startOfVnDay(q.from) : new Date(end.getTime() - DEFAULT_DAYS * DAY_MS);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'from phải là ngày có thật và không sau to' });
    } else if (end.getTime() - start.getTime() > BOOKING_FUNNEL_RETENTION_DAYS * DAY_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: `Tối đa ${BOOKING_FUNNEL_RETENTION_DAYS} ngày`,
      });
    }
    return { from: start, to: end };
  });

class FunnelStageCountDto {
  @ApiProperty({ example: 640, description: 'Số lượt' }) events!: number;
  @ApiProperty({
    example: 210,
    description: 'Số người khác nhau (đã đăng nhập theo tài khoản, khách theo mã thiết bị)',
  })
  people!: number;
}

class FunnelTotalsDto {
  @ApiProperty({ type: FunnelStageCountDto, description: 'Xem đủ điều kiện (từ 15 giây hoặc nửa video)' })
  views!: FunnelStageCountDto;
  @ApiProperty({ type: FunnelStageCountDto, description: 'Bấm "Đặt" trên lộ trình gắn bài' })
  clicks!: FunnelStageCountDto;
  @ApiProperty({ type: FunnelStageCountDto, description: 'Đơn đã trả có nguồn là bài, trừ đơn đã huỷ' })
  orders!: FunnelStageCountDto;
  @ApiProperty({ example: 12_400_000, description: 'Tổng tiền các đơn trên (VND)' }) revenue!: number;
  @ApiProperty({ example: 14, description: 'Số bài có ít nhất một lượt bấm Đặt' }) postsWithClicks!: number;
}

class FunnelRatesDto {
  @ApiProperty({ type: Number, nullable: true, example: 0.12, description: 'Người bấm Đặt / người xem' })
  viewToClick!: number | null;
  @ApiProperty({ type: Number, nullable: true, example: 0.2, description: 'Người có đơn / người bấm Đặt' })
  clickToOrder!: number | null;
  @ApiProperty({ type: Number, nullable: true, example: 0.024, description: 'Người có đơn / người xem' })
  viewToOrder!: number | null;
}

class FunnelDayDto {
  @ApiProperty({ example: '2026-11-29', description: 'Ngày giờ Việt Nam' }) date!: string;
  @ApiProperty() views!: number;
  @ApiProperty() clicks!: number;
  @ApiProperty() orders!: number;
}

class FunnelPostDto {
  @ApiProperty({ description: 'Mã bài' }) postId!: string;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Tiêu đề; null khi bài đã xoá hoặc không còn công khai',
  })
  title!: string | null;
  @ApiProperty() views!: number;
  @ApiProperty() clicks!: number;
  @ApiProperty() orders!: number;
  @ApiProperty({ description: 'VND' }) revenue!: number;
}

export class BookingFunnelResponseDto {
  @ApiProperty({ example: '2026-11-22T17:00:00.000Z', description: 'Đầu khoảng (gồm)' }) from!: string;
  @ApiProperty({ example: '2026-11-29T17:00:00.000Z', description: 'Cuối khoảng (không gồm)' }) to!: string;
  @ApiProperty({ type: FunnelTotalsDto }) totals!: FunnelTotalsDto;
  @ApiProperty({ type: FunnelRatesDto }) rates!: FunnelRatesDto;
  @ApiProperty({ type: [FunnelDayDto], description: 'Chỉ có ngày có số liệu; FE tự điền ngày trống' })
  daily!: FunnelDayDto[];
  @ApiProperty({ type: [FunnelPostDto], description: 'Tối đa 10 bài có đơn, rồi lượt bấm Đặt nhiều nhất' })
  topPosts!: FunnelPostDto[];
}

/** Phễu Reels → bấm Đặt → đơn đã trả (TF122). Chỉ superadmin vì có doanh thu. */
@ApiTags('analytics')
@ApiBearerAuth()
@Controller('analytics/booking-funnel')
@Roles('superadmin')
export class BookingFunnelController {
  constructor(@Inject(BookingFunnelQueries) private readonly funnel: BookingFunnelQueries) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Phễu Reels → bấm Đặt → đơn đã trả: số lượt, số người, tỉ lệ chuyển, theo ngày và top bài',
    description:
      'Ngày theo giờ Việt Nam, gồm cả from và to. Mặc định 7 ngày tới hôm nay, tối đa 90 ngày. ' +
      'Các bước đếm trong cùng khoảng, không theo dõi từng người qua các bước; tỉ lệ tính theo số người.',
  })
  @ApiQuery({ name: 'from', required: false, type: String, example: '2026-11-23' })
  @ApiQuery({ name: 'to', required: false, type: String, example: '2026-11-29' })
  @ApiOkResponse({ type: BookingFunnelResponseDto })
  @ApiBadRequestResponse({ description: 'Ngày sai dạng, from sau to hoặc quá 90 ngày' })
  async overview(@Query() query: Record<string, unknown>): Promise<BookingFunnelResponseDto> {
    const parsed = BookingFunnelQuerySchema.safeParse(query);
    if (!parsed.success) {
      throw new BadRequestException({
        message: 'Tham số không hợp lệ',
        errors: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
      });
    }
    const overview = await this.funnel.overview(parsed.data);
    return { from: parsed.data.from.toISOString(), to: parsed.data.to.toISOString(), ...overview };
  }
}
