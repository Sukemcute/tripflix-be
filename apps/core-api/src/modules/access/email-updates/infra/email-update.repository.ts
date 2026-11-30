import { Inject, Injectable } from '@nestjs/common';
import { buildTransactionHostToken, type ModuleTransactionHost } from '@tripflix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { ACCESS_EVENT_PRODUCER } from '../../auth/infra/drizzle-access.store.js';
import {
  accessOutboxEvents,
  emailUpdateDrafts,
  emailUpdateImages,
  emailUpdatePublications,
  emailUpdateSubscriptions,
  users,
} from '../../db/schema/index.js';
import { EMAIL_UPDATE_REQUESTED, type EmailUpdateRequestedV1 } from '@tripflix/contracts';
import type { EmailUpdateContent, EmailUpdateTemplate } from '../domain/email-update.js';

@Injectable()
export class EmailUpdateRepository {
  constructor(@Inject(buildTransactionHostToken('access')) private readonly host: ModuleTransactionHost) {}

  async saveImage(id: string, base64: string): Promise<void> {
    await this.host.tx.insert(emailUpdateImages).values({ id, base64 }).onConflictDoNothing();
  }

  async findImage(id: string): Promise<string | undefined> {
    const [image] = await this.host.tx
      .select({ base64: emailUpdateImages.base64 })
      .from(emailUpdateImages)
      .where(eq(emailUpdateImages.id, id));
    return image?.base64;
  }

  async listDrafts() {
    return this.host.tx
      .select({
        template: emailUpdateDrafts.template,
        version: emailUpdateDrafts.version,
        content: emailUpdateDrafts.content,
        isPublished: sql<boolean>`${emailUpdatePublications.id} IS NOT NULL`,
      })
      .from(emailUpdateDrafts)
      .leftJoin(emailUpdatePublications, eq(emailUpdatePublications.id, emailUpdateDrafts.version));
  }

  async listPublications() {
    return this.host.tx
      .select()
      .from(emailUpdatePublications)
      .orderBy(desc(emailUpdatePublications.createdAt), desc(emailUpdatePublications.id))
      .limit(25);
  }

  async lockDraft(template: EmailUpdateTemplate) {
    const [draft] = await this.host.tx
      .select()
      .from(emailUpdateDrafts)
      .where(eq(emailUpdateDrafts.template, template))
      .for('update');
    return draft;
  }

  async saveDraft(
    template: EmailUpdateTemplate,
    version: string,
    content: EmailUpdateContent,
    expectedVersion: string | null,
  ) {
    if (expectedVersion === null) {
      const [draft] = await this.host.tx
        .insert(emailUpdateDrafts)
        .values({ template, version, content })
        .onConflictDoNothing()
        .returning();
      return draft;
    }
    const [draft] = await this.host.tx
      .update(emailUpdateDrafts)
      .set({ version, content })
      .where(and(eq(emailUpdateDrafts.template, template), eq(emailUpdateDrafts.version, expectedVersion)))
      .returning();
    return draft;
  }

  async findPublication(id: string) {
    const [publication] = await this.host.tx
      .select()
      .from(emailUpdatePublications)
      .where(eq(emailUpdatePublications.id, id));
    return publication;
  }

  async recordPublication(publication: typeof emailUpdatePublications.$inferInsert) {
    const [saved] = await this.host.tx.insert(emailUpdatePublications).values(publication).returning();
    if (!saved) throw new Error('Không thể lưu lịch sử phát hành');
    return saved;
  }

  async enqueuePublication(message: Omit<EmailUpdateRequestedV1, 'email'>): Promise<number> {
    // Ghi trực tiếp từ tập người đủ điều kiện để không nạp danh sách email vào bộ nhớ của API.
    const result = await this.host.tx.execute(sql`
      INSERT INTO ${accessOutboxEvents} (id, type, version, producer, payload, user_id, occurred_at)
      SELECT gen_random_uuid(), ${EMAIL_UPDATE_REQUESTED}, 1, ${ACCESS_EVENT_PRODUCER},
        ${JSON.stringify(message)}::jsonb || jsonb_build_object('email', ${users.email}),
        ${users.id}, now()
      FROM ${emailUpdateSubscriptions}
      INNER JOIN ${users} ON ${users.id} = ${emailUpdateSubscriptions.userId}
      WHERE ${users.status} = 'active' AND ${users.emailVerifiedAt} IS NOT NULL
    `);
    if (Array.isArray(result) || result.rowCount === null) throw new Error('Không thể đếm email đã xếp hàng');
    return result.rowCount;
  }

  async isSubscribed(userId: string): Promise<boolean> {
    const [subscription] = await this.host.tx
      .select({ userId: emailUpdateSubscriptions.userId })
      .from(emailUpdateSubscriptions)
      .where(eq(emailUpdateSubscriptions.userId, userId));
    return subscription !== undefined;
  }

  async setSubscription(userId: string, isSubscribed: boolean): Promise<void> {
    if (isSubscribed) {
      await this.host.tx.insert(emailUpdateSubscriptions).values({ userId }).onConflictDoNothing();
    } else {
      await this.host.tx.delete(emailUpdateSubscriptions).where(eq(emailUpdateSubscriptions.userId, userId));
    }
  }
}
