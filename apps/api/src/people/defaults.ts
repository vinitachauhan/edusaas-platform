import { DEFAULT_CERTIFICATE_TEMPLATES } from '@edusaas/domain';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** Consent purposes every tenant starts with (ADR 0007 §9); the tenant edits or archives them. */
export const DEFAULT_CONSENT_PURPOSES = [
  {
    key: 'photos_publications',
    title: 'Photos in publications',
    description:
      "We may use photos and videos of your child from school events in our newsletter, website and social media pages. We never publish your child's full name with a photo.",
    required: false,
  },
  {
    key: 'transport_vendor',
    title: 'Sharing details with the transport provider',
    description:
      'If your child uses school transport, we share their name, pick-up point and your phone number with the transport provider so they can run the route and reach you.',
    required: false,
  },
  {
    key: 'app_account',
    title: 'An app account for your child',
    description:
      'Your child gets their own sign-in to see their timetable, homework and results. You can ask us to close it at any time.',
    required: false,
  },
] as const;

/**
 * Creates the default certificate templates and consent purposes once per tenant,
 * the first time either list is opened. The conditional update makes it run once
 * even when two requests arrive together.
 */
export async function ensurePeopleDefaults(trx: TenantTrx, tenantId: string): Promise<void> {
  const claimed = await trx
    .updateTable('app.tenant')
    .set({ people_defaults_at: new Date() })
    .where('people_defaults_at', 'is', null)
    .returning('tenant_id')
    .executeTakeFirst();
  if (!claimed) return;
  await trx
    .insertInto('app.certificate_template')
    .values(DEFAULT_CERTIFICATE_TEMPLATES.map((t) => ({ tenant_id: tenantId, ...t })))
    .onConflict((oc) => oc.doNothing())
    .execute();
  await trx
    .insertInto('app.consent_purpose')
    .values(DEFAULT_CONSENT_PURPOSES.map((p) => ({ tenant_id: tenantId, ...p })))
    .onConflict((oc) => oc.doNothing())
    .execute();
}
