import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { conflict, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { renderMarkdown } from './infra';

export type Audience = 'public' | 'tenant' | 'internal';

/** Who may read which audiences: anyone → public; tenant users → public + tenant; agents → all. */
const VISIBLE: Record<Audience, Audience[]> = {
  public: ['public'],
  tenant: ['public', 'tenant'],
  internal: ['public', 'tenant', 'internal'],
};

export interface ArticleInput {
  slug: string;
  title: string;
  summary: string;
  body: string;
  category: string;
  audience: Audience;
}

/** Knowledge base (ADR 0006 §7): Markdown articles, PostgreSQL full-text search (D13). */
@Injectable()
export class KbService {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly audit: PlatformAudit,
  ) {}

  /** Published articles a reader may see, best match first. */
  async search(reader: Audience, q: string | undefined, category: string | undefined, limit = 20) {
    let query = this.db
      .selectFrom('platform.kb_article')
      .select(['slug', 'title', 'summary', 'category', 'audience', 'updated_at'])
      .where('status', '=', 'published')
      .where('audience', 'in', VISIBLE[reader]);
    if (category) query = query.where('category', '=', category);
    const text = q?.trim();
    if (text) {
      const tsq = sql`websearch_to_tsquery('english', ${text})`;
      query = query
        .where(sql<boolean>`search @@ ${tsq}`)
        .orderBy(sql`ts_rank(search, ${tsq})`, 'desc');
    }
    return query.orderBy('title').limit(Math.min(limit, 50)).execute();
  }

  async categories(reader: Audience) {
    const rows = await this.db
      .selectFrom('platform.kb_article')
      .select(['category', sql<number>`count(*)::int`.as('articles')])
      .where('status', '=', 'published')
      .where('audience', 'in', VISIBLE[reader])
      .groupBy('category')
      .orderBy('category')
      .execute();
    return rows;
  }

  async read(reader: Audience, slug: string) {
    const a = await this.db
      .selectFrom('platform.kb_article')
      .select([
        'id',
        'slug',
        'title',
        'summary',
        'body',
        'category',
        'audience',
        'updated_at',
        'published_at',
      ])
      .where('slug', '=', slug)
      .where('status', '=', 'published')
      .where('audience', 'in', VISIBLE[reader])
      .executeTakeFirst();
    if (!a) throw notFound('Article');
    const { body, id: _id, ...rest } = a;
    return { ...rest, html: renderMarkdown(body) };
  }

  async feedback(reader: Audience, slug: string, helpful: boolean) {
    const r = await this.db
      .updateTable('platform.kb_article')
      .set(helpful ? { helpful_yes: sql`helpful_yes + 1` } : { helpful_no: sql`helpful_no + 1` })
      .where('slug', '=', slug)
      .where('status', '=', 'published')
      .where('audience', 'in', VISIBLE[reader])
      .executeTakeFirst();
    if (!r.numUpdatedRows) throw notFound('Article');
  }

  // ------------------------------------------------------------------ editing

  list() {
    return this.db
      .selectFrom('platform.kb_article')
      .select([
        'id',
        'slug',
        'title',
        'category',
        'audience',
        'status',
        'helpful_yes',
        'helpful_no',
        'updated_at',
        'published_at',
      ])
      .orderBy('updated_at', 'desc')
      .execute();
  }

  async get(id: string) {
    const a = await this.db
      .selectFrom('platform.kb_article')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Article');
    const { search: _s, ...rest } = a;
    return { ...rest, html: renderMarkdown(a.body) };
  }

  preview(body: string) {
    return { html: renderMarkdown(body) };
  }

  async save(me: StaffContext, id: string | null, a: ArticleInput) {
    const now = this.clock.now();
    const clash = await this.db
      .selectFrom('platform.kb_article')
      .select('id')
      .where('slug', '=', a.slug)
      .$if(!!id, (q) => q.where('id', '!=', id!))
      .executeTakeFirst();
    if (clash) throw conflict('slug_taken', 'Another article uses that address');
    const values = { ...a, updated_by: me.staffId, updated_at: now };
    const row = id
      ? await this.db
          .updateTable('platform.kb_article')
          .set(values)
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirst()
      : await this.db
          .insertInto('platform.kb_article')
          .values({ ...values, created_at: now } as never)
          .returning('id')
          .executeTakeFirst();
    if (!row) throw notFound('Article');
    await this.audit.record(me, {
      action: id ? 'kb.article_updated' : 'kb.article_created',
      target: { type: 'kb_article', id: row.id },
      metadata: { slug: a.slug },
    });
    return this.get(row.id);
  }

  async setStatus(me: StaffContext, id: string, status: 'draft' | 'published' | 'archived') {
    const now = this.clock.now();
    const r = await this.db
      .updateTable('platform.kb_article')
      .set({
        status,
        updated_at: now,
        updated_by: me.staffId,
        ...(status === 'published' ? { published_at: now } : {}),
      })
      .where('id', '=', id)
      .returning('slug')
      .executeTakeFirst();
    if (!r) throw notFound('Article');
    await this.audit.record(me, {
      action: `kb.article_${status}`,
      target: { type: 'kb_article', id },
      metadata: { slug: r.slug },
    });
    return this.get(id);
  }
}
