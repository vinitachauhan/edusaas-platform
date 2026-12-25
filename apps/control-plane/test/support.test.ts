import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { inSegment } from '../src/support/announcements.service';
import { stripQuoted } from '../src/support/inbound.service';
import { hmacMatches, jiraCategory, linearCategory, renderMarkdown } from '../src/support/infra';

describe('inbound email (ADR 0006 §2)', () => {
  it('keeps only the new text of a reply', () => {
    expect(
      stripQuoted('Thanks, that worked.\r\n\r\nOn Mon, 4 Jan 2027, Support wrote:\r\n> Try this'),
    ).toBe('Thanks, that worked.');
    expect(stripQuoted('New text\n> quoted line\nmore new')).toBe('New text\nmore new');
    expect(stripQuoted('Hi\n-----Original Message-----\nFrom: x')).toBe('Hi');
    // Nothing but a quote: keep it rather than lose the message.
    expect(stripQuoted('> only quoted')).toBe('> only quoted');
  });
});

describe('signatures', () => {
  const raw = Buffer.from('{"a":1}');
  const sig = createHmac('sha256', 'secret').update(raw).digest('hex');
  it('accepts the right HMAC, with or without a prefix, in either case', () => {
    expect(hmacMatches('secret', raw, sig)).toBe(true);
    expect(hmacMatches('secret', raw, `sha256=${sig}`, 'sha256=')).toBe(true);
    expect(hmacMatches('secret', raw, sig.toUpperCase())).toBe(true);
  });
  it('refuses a wrong, missing or truncated signature', () => {
    expect(hmacMatches('other', raw, sig)).toBe(false);
    expect(hmacMatches('secret', raw, undefined)).toBe(false);
    expect(hmacMatches('secret', raw, sig.slice(0, 10))).toBe(false);
    expect(hmacMatches('secret', Buffer.from('{"a":2}'), sig)).toBe(false);
  });
});

describe('issue tracker status mapping (ADR 0006 §6)', () => {
  it('maps Linear state types and Jira status categories', () => {
    expect(
      ['backlog', 'unstarted', 'started', 'completed', 'canceled'].map(linearCategory),
    ).toEqual(['todo', 'todo', 'in_progress', 'done', 'cancelled']);
    expect(['new', 'indeterminate', 'done'].map(jiraCategory)).toEqual([
      'todo',
      'in_progress',
      'done',
    ]);
  });
});

describe('knowledge-base Markdown (ADR 0006 §7)', () => {
  it('renders Markdown with raw HTML escaped and unsafe links refused', () => {
    const html = renderMarkdown(
      '# Title\n\n<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](data:text/html,x) [c](https://example.org) [d](/help/x)',
    );
    expect(html).toContain('<h1>Title</h1>');
    expect(html).not.toContain('<img');
    expect(html).not.toMatch(/href="(javascript|data):/i);
    expect(html).toContain(
      '<a href="https://example.org" target="_blank" rel="noopener noreferrer">c</a>',
    );
    expect(html).toContain('<a href="/help/x">d</a>');
  });
});

describe('announcement segments (ADR 0006 §8)', () => {
  const t = {
    tenant_id: 't1',
    region: 'in' as const,
    country: 'IN',
    plan_key: 'growth',
    org_type: 'school',
    subscription_state: 'active',
  };
  it('treats empty lists as everyone and needs every listed field to match', () => {
    expect(inSegment({}, t)).toBe(true);
    expect(inSegment({ regions: ['in'], plans: ['growth', 'starter'] }, t)).toBe(true);
    expect(inSegment({ regions: ['us'] }, t)).toBe(false);
    expect(inSegment({ regions: ['in'], orgTypes: ['coaching'] }, t)).toBe(false);
    expect(inSegment({ plans: ['growth'] }, { ...t, plan_key: null })).toBe(false);
    expect(inSegment({ tenantIds: ['t1'] }, t)).toBe(true);
  });
});
