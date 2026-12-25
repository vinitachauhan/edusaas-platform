import { HttpException } from '@nestjs/common';
import type { ErrorEvent } from '@sentry/node';
import { describe, expect, it } from 'vitest';
import { z } from '@edusaas/config';
import { badRequest } from '../src/common/errors';
import { isUnexpected, scrubEvent } from '../src/infra/error-reporting';

describe('error reporting', () => {
  it('strips request bodies, headers, cookies, query strings, users and breadcrumbs', () => {
    const event = {
      type: undefined,
      message: 'boom',
      tags: { tenant_id: 't1', region: 'in' },
      request: {
        url: 'https://api.in.edusaas.test/v1/students',
        method: 'POST',
        data: { full_name: 'Asha Rao', phone: '+919800000000' },
        headers: { cookie: 'eds_session=secret', authorization: 'Bearer x' },
        cookies: { eds_session: 'secret' },
        query_string: 'email=asha@example.com',
      },
      user: { email: 'asha@example.com', ip_address: '203.0.113.9' },
      breadcrumbs: [{ message: 'select * from app.student where full_name = $1' }],
    } as ErrorEvent;
    const out = scrubEvent(event);
    const text = JSON.stringify(out);
    for (const secret of [
      'Asha',
      '+9198',
      'secret',
      'Bearer',
      'asha@example.com',
      '203.0.113.9',
      'select *',
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(out.tags).toEqual({ tenant_id: 't1', region: 'in' });
    expect(out.request?.url).toBe('https://api.in.edusaas.test/v1/students');
  });

  it('reports bugs and 5xx, not answers the person can act on', () => {
    expect(isUnexpected(new Error('db down'))).toBe(true);
    expect(isUnexpected(new HttpException('bad gateway', 502))).toBe(true);
    expect(isUnexpected(badRequest('x', 'y'))).toBe(false);
    expect(isUnexpected(new HttpException('nope', 404))).toBe(false);
    expect(isUnexpected(new z.ZodError([]))).toBe(false);
  });
});
