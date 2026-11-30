import { Body, Controller, Get, Inject, Param, Patch, Query, UseFilters } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiConflictResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '@tripflix/auth';
import type { z } from 'zod';
import { CalendarAdminUseCases } from '../application/calendar-admin.use-cases.js';
import { CommerceCacheInvalidator } from '../application/cache-invalidator.js';
import {
  AdminFlightDayDto,
  AdminRoomDayDto,
  CalendarRangeQueryDto,
  CalendarRangeQuerySchema,
  UpdateCalendarResultDto,
  UpdateFlightCalendarDto,
  UpdateFlightCalendarRequestSchema,
  UpdateRoomCalendarDto,
  UpdateRoomCalendarRequestSchema,
} from './admin-calendar.dto.js';
import { CommerceErrorFilter, ZodQuery } from './http.js';
import { AdmissionLane } from '../../platform/admission-lane.decorator.js';

/** Màn "Lịch trống & giá" trong trang quản trị: xem và sửa giá, số phòng / ghế, luật bán theo khoảng ngày. Chỉ superadmin. */
@ApiTags('admin-commerce')
@ApiBearerAuth()
@Controller('admin/commerce')
@AdmissionLane('exempt')
@UseFilters(CommerceErrorFilter)
@Roles('superadmin')
export class AdminCalendarController {
  constructor(
    @Inject(CalendarAdminUseCases) private readonly calendar: CalendarAdminUseCases,
    @Inject(CommerceCacheInvalidator) private readonly cache: CommerceCacheInvalidator,
  ) {}

  @Get('room-types/:id/calendar')
  @ApiOkResponse({ type: AdminRoomDayDto, isArray: true })
  getRoomCalendar(@Param('id') id: string, @Query(new ZodQuery(CalendarRangeQuerySchema)) query: CalendarRangeQueryDto) {
    return this.calendar.getRoomCalendar(id, query);
  }

  @Patch('room-types/:id/calendar')
  @ApiBody({ type: UpdateRoomCalendarDto })
  @ApiOkResponse({ type: UpdateCalendarResultDto })
  @ApiConflictResponse({ description: 'Có ngày chưa mở bán, hoặc giảm số phòng dưới số đã giữ + đã bán (kèm danh sách ngày)' })
  async updateRoomCalendar(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body(new ZodQuery(UpdateRoomCalendarRequestSchema)) body: z.infer<typeof UpdateRoomCalendarRequestSchema>,
  ) {
    const { from, to, ...patch } = body;
    // Use case là một transaction: trả về nghĩa là đã commit, lúc này mới xoá cache để trang tìm thấy ngay.
    const result = await this.calendar.updateRoomCalendar(user.userId, id, { from, to }, patch);
    await this.cache.invalidate('room_calendar.updated');
    return result;
  }

  @Get('flights/:id/calendar')
  @ApiOkResponse({ type: AdminFlightDayDto, isArray: true })
  getFlightCalendar(@Param('id') id: string, @Query(new ZodQuery(CalendarRangeQuerySchema)) query: CalendarRangeQueryDto) {
    return this.calendar.getFlightCalendar(id, query);
  }

  @Patch('flights/:id/calendar')
  @ApiBody({ type: UpdateFlightCalendarDto })
  @ApiOkResponse({ type: UpdateCalendarResultDto })
  @ApiConflictResponse({ description: 'Có ngày chưa mở bán, hoặc giảm số ghế dưới số đã giữ + đã bán (kèm danh sách ngày)' })
  async updateFlightCalendar(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body(new ZodQuery(UpdateFlightCalendarRequestSchema)) body: z.infer<typeof UpdateFlightCalendarRequestSchema>,
  ) {
    const { from, to, ...patch } = body;
    const result = await this.calendar.updateFlightCalendar(user.userId, id, { from, to }, patch);
    await this.cache.invalidate('flight_calendar.updated');
    return result;
  }
}
