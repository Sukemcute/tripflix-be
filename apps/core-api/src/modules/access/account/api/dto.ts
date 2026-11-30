import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import { ENC_PASSWORD_DESCRIPTION, PLAIN_PASSWORD_DESCRIPTION, TravelPreferencesDto } from '../../auth/api/dto.js';
import {
  currentPasswordField,
  dateOfBirthField,
  displayNameField,
  genderField,
  nationalityField,
  newPasswordField,
  usernameField,
} from '../../auth/api/validation.js';
import { USERNAME_MAX, USERNAME_MIN, USERNAME_PATTERN } from '../domain/username.js';
import { NEW_PASSWORD_MAX, PASSWORD_MIN } from '../../auth/domain/credentials.js';
import {
  AVATAR_DECOR_ID_PATTERN,
  AVATAR_DECOR_MAX_STICKERS,
  AVATAR_STICKER_POS_MAX,
  AVATAR_STICKER_POS_MIN,
  AVATAR_STICKER_SCALE_MAX,
  AVATAR_STICKER_SCALE_MIN,
} from '../domain/avatar-decor.js';
import { DISPLAY_NAME_MAX } from '../../auth/domain/text-rules.js';
import { GENDERS, MAX_AGE, MIN_AGE, normalizePhone, PHONE_PATTERN } from '../domain/personal-info.js';
import {
  TRAVEL_BUDGET_LEVELS,
  TRAVEL_INTERESTS,
  TRAVEL_PREFERENCES_STATUSES,
  TRAVEL_REGIONS,
  type TravelPreferences,
} from '../domain/travel-preferences.js';

const uniqueCodes = <T extends readonly [string, ...string[]]>(codes: T) =>
  z
    .array(z.enum(codes))
    .max(codes.length)
    .refine((ids) => new Set(ids).size === ids.length, 'Không được chọn trùng');

export const TravelPreferencesSchema = z.strictObject({
  status: z.enum(TRAVEL_PREFERENCES_STATUSES),
  interests: uniqueCodes(TRAVEL_INTERESTS),
  regions: uniqueCodes(TRAVEL_REGIONS),
  budgetLevels: uniqueCodes(TRAVEL_BUDGET_LEVELS),
  updatedAt: z.iso.datetime({ offset: true }),
});

/** Chuỗi trống (hoặc chỉ có khoảng trắng) nghĩa là xoá trường đó. */
const blankToNull = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? null : value);

/**
 * Chỉ gửi những trường muốn đổi; trường không gửi thì giữ nguyên, gửi null hoặc "" thì xoá (trừ tên hiển thị).
 * Ngày sinh tính tuổi theo ngày hiện tại khi gọi API.
 */
export const UpdateProfileRequestSchema = z
  .object({
    displayName: displayNameField().optional(),
    phone: z
      .preprocess(
        (v) => (typeof v === 'string' ? (blankToNull(v) === null ? null : normalizePhone(v)) : v),
        z.string().regex(PHONE_PATTERN, 'Số điện thoại gồm 8–15 chữ số, có thể bắt đầu bằng +').nullable(),
      )
      .optional(),
    dateOfBirth: z.preprocess(blankToNull, dateOfBirthField().nullable()).optional(),
    gender: z.preprocess(blankToNull, genderField().nullable()).optional(),
    nationality: z.preprocess(blankToNull, nationalityField().nullable()).optional(),
    travelPreferences: TravelPreferencesSchema.nullable().optional(),
  })
  .refine((v) => Object.values(v).some((field) => field !== undefined), 'Cần ít nhất một trường để cập nhật');

export const SetAvatarRequestSchema = z.object({ mediaId: z.uuid('Mã ảnh không hợp lệ') });

export const ChangeUsernameRequestSchema = z.object({ username: usernameField() });

const decorId = z.string().regex(AVATAR_DECOR_ID_PATTERN, 'Mã khung hoặc phụ kiện không hợp lệ');

/** Khung và phụ kiện quanh ảnh đại diện (TF109): chỉ kiểm định dạng và giới hạn, mã do app định nghĩa. */
export const AvatarDecorSchema = z.strictObject({
  frameId: decorId,
  stickers: z
    .array(
      z.strictObject({
        instanceId: z.string().min(1).max(64),
        presetId: decorId,
        x: z.number().min(AVATAR_STICKER_POS_MIN).max(AVATAR_STICKER_POS_MAX),
        y: z.number().min(AVATAR_STICKER_POS_MIN).max(AVATAR_STICKER_POS_MAX),
        scale: z.number().min(AVATAR_STICKER_SCALE_MIN).max(AVATAR_STICKER_SCALE_MAX),
        rotationDeg: z.number().min(-3600).max(3600),
        isFlipped: z.boolean(),
      }),
    )
    .max(AVATAR_DECOR_MAX_STICKERS, `Tối đa ${AVATAR_DECOR_MAX_STICKERS} phụ kiện`),
});

export class ChangeUsernameDto {
  @ApiProperty({
    minLength: USERNAME_MIN,
    maxLength: USERNAME_MAX,
    pattern: USERNAME_PATTERN.source,
    example: 'khang_nguyen',
    description: 'Gửi kèm @ hay chữ hoa cũng được, lưu chữ thường',
  })
  username!: string;
}

export class SetAvatarDto {
  @ApiProperty({ format: 'uuid', description: 'assetId của ảnh đã tải lên xong qua POST /media/uploads' }) mediaId!: string;
}

export const ChangePasswordRequestSchema = z
  .object({
    currentPassword: currentPasswordField(),
    newPassword: newPasswordField(),
  })
  .refine((v) => v.currentPassword !== v.newPassword, {
    path: ['newPassword'],
    message: 'Mật khẩu mới phải khác mật khẩu hiện tại',
  });

export class UpdateProfileDto {
  @ApiPropertyOptional({ maxLength: DISPLAY_NAME_MAX, example: 'Khang Nguyễn' }) displayName?: string;
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    example: '0912345678',
    description: '8–15 chữ số, có thể bắt đầu bằng +; dấu cách, chấm, gạch được bỏ. null hoặc "" để xoá.',
  })
  phone?: string | null;
  @ApiPropertyOptional({ type: String, format: 'date', nullable: true, example: '2000-05-20', description: `Tuổi ${MIN_AGE}–${MAX_AGE}` })
  dateOfBirth?: string | null;
  @ApiPropertyOptional({ enum: GENDERS, nullable: true }) gender?: (typeof GENDERS)[number] | null;
  @ApiPropertyOptional({ type: String, nullable: true, example: 'VN', description: 'ISO 3166-1 alpha-2' })
  nationality?: string | null;
  @ApiPropertyOptional({ type: TravelPreferencesDto, nullable: true, description: 'null để xoá (làm lại khảo sát)' })
  travelPreferences?: TravelPreferences | null;
}

export class ChangePasswordDto {
  @ApiPropertyOptional({ description: ENC_PASSWORD_DESCRIPTION }) encCurrentPassword?: string;
  @ApiPropertyOptional({ description: PLAIN_PASSWORD_DESCRIPTION }) currentPassword?: string;
  @ApiPropertyOptional({ description: ENC_PASSWORD_DESCRIPTION }) encNewPassword?: string;
  @ApiPropertyOptional({ minLength: PASSWORD_MIN, maxLength: NEW_PASSWORD_MAX, description: PLAIN_PASSWORD_DESCRIPTION })
  newPassword?: string;
}

export class SessionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ type: String, nullable: true, example: 'Pixel 8' }) deviceName!: string | null;
  @ApiProperty({ type: String, nullable: true }) userAgent!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ format: 'date-time' }) lastUsedAt!: string;
  @ApiProperty({ description: 'Phiên của access token đang gọi' }) isCurrent!: boolean;
}
