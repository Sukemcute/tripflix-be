import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { z } from 'zod';
import {
  MAX_CUSTOM_TEMPLATE_LENGTH,
  EmailUpdateDraftContentSchema,
  EmailUpdateTemplateSchema,
  type EmailUpdateTemplate,
} from '../domain/email-update.js';

export const SaveEmailUpdateDraftSchema = z.object({
  template: EmailUpdateTemplateSchema,
  content: EmailUpdateDraftContentSchema,
  expectedVersion: z.uuid().nullable(),
});

export const PublishEmailUpdateSchema = z.object({ template: EmailUpdateTemplateSchema, version: z.uuid() });
export const UploadEmailImageSchema = z.object({ base64: z.base64().max(88_000) });

export class UploadEmailImageDto {
  @ApiProperty({ format: 'byte', maxLength: 88_000 }) base64!: string;
}

export class EmailImageUrlDto {
  @ApiProperty() url!: string;
}

export const EmailUpdateSubscriptionSchema = z.object({ isSubscribed: z.boolean() });

export class EmailUpdateContentDto {
  @ApiProperty({ maxLength: 150 }) subject!: string;
  @ApiProperty({ maxLength: 150 }) heading!: string;
  @ApiProperty({ maxLength: 4000 }) body!: string;
  @ApiPropertyOptional({ enum: ['markdown'] }) bodyFormat?: 'markdown';
  @ApiProperty({ example: '#18242B' }) textColor!: string;
  @ApiProperty({ example: '#BC331E' }) accentColor!: string;
  @ApiProperty({ example: '#FFFFFF' }) buttonTextColor!: string;
  @ApiProperty({ maxLength: 60 }) buttonLabel!: string;
  @ApiProperty({ maxLength: 500 }) buttonUrl!: string;
  @ApiPropertyOptional({ maxLength: MAX_CUSTOM_TEMPLATE_LENGTH }) customMarkdown?: string;
  @ApiPropertyOptional({ maxLength: MAX_CUSTOM_TEMPLATE_LENGTH, deprecated: true }) customHtml?: string;
}

export class EmailUpdateInputDto {
  @ApiProperty({ enum: EmailUpdateTemplateSchema.options, enumName: 'EmailUpdateTemplate' })
  template!: EmailUpdateTemplate;
  @ApiProperty({ type: EmailUpdateContentDto }) content!: EmailUpdateContentDto;
}

export class SaveEmailUpdateDraftDto extends EmailUpdateInputDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) expectedVersion!: string | null;
}

export class EmailUpdateDraftDto extends EmailUpdateInputDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) version!: string | null;
  @ApiProperty() isPublished!: boolean;
}

export class PublishEmailUpdateDto {
  @ApiProperty({ enum: EmailUpdateTemplateSchema.options, enumName: 'EmailUpdateTemplate' })
  template!: EmailUpdateTemplate;
  @ApiProperty({ type: String, format: 'uuid' }) version!: string;
}

export class EmailUpdatePublicationDto {
  @ApiProperty({ type: String, format: 'uuid' }) id!: string;
  @ApiProperty({ enum: EmailUpdateTemplateSchema.options, enumName: 'EmailUpdateTemplate' })
  template!: EmailUpdateTemplate;
  @ApiProperty() subject!: string;
  @ApiProperty({ type: String, format: 'uuid' }) publishedBy!: string;
  @ApiProperty({ type: 'integer' }) recipientCount!: number;
  @ApiProperty({ type: String, format: 'date-time' }) publishedAt!: string;
}

export class EmailUpdateWorkspaceDto {
  @ApiProperty({ type: [EmailUpdateDraftDto] }) drafts!: EmailUpdateDraftDto[];
  @ApiProperty({ type: [EmailUpdatePublicationDto] }) history!: EmailUpdatePublicationDto[];
}

export class EmailUpdatePreviewDto {
  @ApiProperty() html!: string;
  @ApiProperty() subject!: string;
}

export class EmailUpdatePublicationPreviewDto extends EmailUpdatePreviewDto {
  @ApiProperty() isReconstructed!: boolean;
}

export class EmailUpdateAcceptedDto {
  @ApiProperty() accepted!: boolean;
}

export class EmailUpdateSubscriptionDto {
  @ApiProperty() isSubscribed!: boolean;
}
