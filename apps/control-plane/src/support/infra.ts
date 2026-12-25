import { createHmac, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import MarkdownIt from 'markdown-it';
import { AppError } from '@edusaas/http';
import type { IssueStatusCategory } from '@edusaas/db';
import type { ControlEnv } from '../env';

// ------------------------------------------------------------------ outgoing messages

export type SupportTemplate =
  | 'ticket_received'
  | 'ticket_reply'
  | 'ticket_resolved'
  | 'sla_breach'
  | 'announcement'
  | 'data_request_update';

export interface SupportMessage {
  channel: 'email' | 'whatsapp';
  to: string;
  template: SupportTemplate;
  /** Email Reply-To, so replies thread onto the ticket. */
  replyTo?: string;
  params: Record<string, string>;
}

export interface SupportSender {
  send(m: SupportMessage): Promise<void>;
}
export const SUPPORT_SENDER = Symbol('SUPPORT_SENDER');

/** Local, dev and test: logs, and keeps the last messages for tests (SES/WhatsApp in production). */
export class LogSupportSender implements SupportSender {
  private readonly logger = new Logger('SupportMessages');
  readonly sent: SupportMessage[] = [];
  async send(m: SupportMessage): Promise<void> {
    this.sent.push(m);
    if (this.sent.length > 500) this.sent.shift();
    this.logger.log(`[${m.channel}] ${m.template} → ${m.to}`);
  }
}

// ------------------------------------------------------------------ signatures

/** Constant-time comparison of a hex or base64 signature with the expected HMAC. */
export function hmacMatches(
  secret: string,
  raw: Buffer,
  given: string | undefined,
  prefix = '',
): boolean {
  if (!given) return false;
  const value = prefix && given.startsWith(prefix) ? given.slice(prefix.length) : given;
  const expected = createHmac('sha256', secret).update(raw).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(value.toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
}

export const signHex = (secret: string, raw: Buffer | string) =>
  createHmac('sha256', secret).update(raw).digest('hex');

// ------------------------------------------------------------------ issue trackers (ADR 0006 §6)

export interface TrackerIssue {
  externalId: string;
  key: string;
  url: string;
  title: string;
  status: string;
  category: IssueStatusCategory;
}

export interface IssueTracker {
  readonly name: 'linear' | 'jira' | 'simulated';
  create(i: { title: string; description: string }): Promise<TrackerIssue>;
  get(externalId: string): Promise<TrackerIssue>;
}
export const ISSUE_TRACKER = Symbol('ISSUE_TRACKER');

const trackerError = (tracker: string, detail: string) =>
  new AppError(502, 'tracker_error', `${tracker} did not accept the request: ${detail}`);

/** Linear state.type → our category. */
export function linearCategory(type: string): IssueStatusCategory {
  if (type === 'completed') return 'done';
  if (type === 'canceled') return 'cancelled';
  if (type === 'started') return 'in_progress';
  return 'todo';
}

export class LinearTracker implements IssueTracker {
  readonly name = 'linear' as const;
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly teamId: string,
  ) {}

  private async gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: this.apiKey },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw trackerError('Linear', (e as Error).message);
    }
    const json = (await res.json().catch(() => ({}))) as {
      data?: T;
      errors?: Array<{ message: string }>;
    };
    if (!res.ok || json.errors?.length || !json.data)
      throw trackerError('Linear', json.errors?.[0]?.message ?? `HTTP ${res.status}`);
    return json.data;
  }

  private static map(i: {
    id: string;
    identifier: string;
    url: string;
    title: string;
    state: { name: string; type: string };
  }): TrackerIssue {
    return {
      externalId: i.id,
      key: i.identifier,
      url: i.url,
      title: i.title,
      status: i.state.name,
      category: linearCategory(i.state.type),
    };
  }

  async create(i: { title: string; description: string }) {
    const d = await this.gql<{
      issueCreate: { success: boolean; issue: Parameters<typeof LinearTracker.map>[0] };
    }>(
      `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url title state { name type } } } }`,
      { input: { teamId: this.teamId, title: i.title, description: i.description } },
    );
    if (!d.issueCreate.success) throw trackerError('Linear', 'issueCreate failed');
    return LinearTracker.map(d.issueCreate.issue);
  }

  async get(id: string) {
    const d = await this.gql<{ issue: Parameters<typeof LinearTracker.map>[0] }>(
      `query($id: String!) { issue(id: $id) { id identifier url title state { name type } } }`,
      { id },
    );
    return LinearTracker.map(d.issue);
  }
}

/** Jira statusCategory.key → our category ("done" covers won't-do too: Jira does not tell them apart). */
export function jiraCategory(key: string): IssueStatusCategory {
  if (key === 'done') return 'done';
  if (key === 'indeterminate') return 'in_progress';
  return 'todo';
}

export class JiraTracker implements IssueTracker {
  readonly name = 'jira' as const;
  constructor(
    private readonly base: string,
    private readonly email: string,
    private readonly token: string,
    private readonly projectKey: string,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(new URL(path, this.base), {
        method,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Basic ${Buffer.from(`${this.email}:${this.token}`).toString('base64')}`,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      throw trackerError('Jira', (e as Error).message);
    }
    const json = (await res.json().catch(() => ({}))) as T & { errorMessages?: string[] };
    if (!res.ok) throw trackerError('Jira', json.errorMessages?.[0] ?? `HTTP ${res.status}`);
    return json;
  }

  async create(i: { title: string; description: string }) {
    const created = await this.call<{ id: string; key: string }>('POST', '/rest/api/3/issue', {
      fields: {
        project: { key: this.projectKey },
        summary: i.title,
        issuetype: { name: 'Bug' },
        description: {
          type: 'doc',
          version: 1,
          content: i.description
            .split(/\n{2,}/)
            .map((p) => ({ type: 'paragraph', content: [{ type: 'text', text: p }] })),
        },
      },
    });
    return this.get(created.key);
  }

  async get(idOrKey: string) {
    const i = await this.call<{
      id: string;
      key: string;
      fields: { summary: string; status: { name: string; statusCategory: { key: string } } };
    }>('GET', `/rest/api/3/issue/${encodeURIComponent(idOrKey)}?fields=summary,status`);
    return {
      externalId: i.id,
      key: i.key,
      url: new URL(`/browse/${i.key}`, this.base).toString(),
      title: i.fields.summary,
      status: i.fields.status.name,
      category: jiraCategory(i.fields.status.statusCategory.key),
    };
  }
}

/**
 * Local, dev and test only. Issues live in issue_link itself; staff move them through
 * states with the console's "simulate" control, so escalation can be tried without keys.
 */
export class SimulatedTracker implements IssueTracker {
  readonly name = 'simulated' as const;
  private n = 0;
  constructor(private readonly base: string) {}
  async create(i: { title: string }) {
    const id = `SIM-${Date.now().toString(36)}-${++this.n}`;
    return {
      externalId: id,
      key: id,
      url: new URL(`/support/simulated-issues/${id}`, this.base).toString(),
      title: i.title,
      status: 'Todo',
      category: 'todo' as const,
    };
  }
  /** Never called: the simulated tracker's state is the stored link. */
  async get(): Promise<TrackerIssue> {
    throw new AppError(400, 'simulated_tracker', 'The simulated tracker has no remote state');
  }
}

/** The configured tracker, the simulated one outside staging/production, or null (escalation refused). */
export function trackerFrom(env: ControlEnv): IssueTracker | null {
  if (env.ISSUE_TRACKER === 'linear' && env.LINEAR_API_KEY && env.LINEAR_TEAM_ID)
    return new LinearTracker(env.LINEAR_API_URL, env.LINEAR_API_KEY, env.LINEAR_TEAM_ID);
  if (
    env.ISSUE_TRACKER === 'jira' &&
    env.JIRA_BASE_URL &&
    env.JIRA_EMAIL &&
    env.JIRA_API_TOKEN &&
    env.JIRA_PROJECT_KEY
  )
    return new JiraTracker(
      env.JIRA_BASE_URL,
      env.JIRA_EMAIL,
      env.JIRA_API_TOKEN,
      env.JIRA_PROJECT_KEY,
    );
  if (env.APP_ENV === 'staging' || env.APP_ENV === 'production') return null;
  return new SimulatedTracker(env.ADMIN_APP_URL);
}

// ------------------------------------------------------------------ Sentry (ADR 0006 §5)

export interface SentryIssue {
  id: string;
  title: string;
  culprit: string | null;
  level: string;
  count: string;
  lastSeen: string;
  permalink: string;
}

export interface ErrorLookup {
  configured: boolean;
  recent(region: string, tenantId: string): Promise<SentryIssue[]>;
}
export const ERROR_LOOKUP = Symbol('ERROR_LOOKUP');

export class SentryLookup implements ErrorLookup {
  private readonly projects: Record<string, string>;
  constructor(private readonly env: ControlEnv) {
    this.projects = Object.fromEntries(
      (env.SENTRY_PROJECTS ?? '')
        .split(',')
        .map((p) => p.trim().split('='))
        .filter((p): p is [string, string] => p.length === 2 && !!p[0] && !!p[1]),
    );
  }

  get configured() {
    return !!(
      this.env.SENTRY_API_TOKEN &&
      this.env.SENTRY_ORG &&
      Object.keys(this.projects).length
    );
  }

  async recent(region: string, tenantId: string): Promise<SentryIssue[]> {
    const project = this.projects[region];
    if (!this.configured || !project) return [];
    const url = new URL(
      `/api/0/projects/${encodeURIComponent(this.env.SENTRY_ORG!)}/${encodeURIComponent(project)}/issues/`,
      this.env.SENTRY_API_URL,
    );
    url.searchParams.set('query', `tenant_id:${tenantId} is:unresolved`);
    url.searchParams.set('statsPeriod', '14d');
    url.searchParams.set('limit', '10');
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${this.env.SENTRY_API_TOKEN}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new AppError(502, 'sentry_error', `Sentry returned ${res.status}`);
    const rows = (await res.json()) as SentryIssue[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      culprit: r.culprit,
      level: r.level,
      count: r.count,
      lastSeen: r.lastSeen,
      permalink: r.permalink,
    }));
  }
}

// ------------------------------------------------------------------ Markdown

/** Raw HTML off; markdown-it's link check refuses javascript:, vbscript: and data: URLs. */
const md = new MarkdownIt({ html: false, linkify: true, breaks: false });
md.validateLink = (url: string) => /^(https?:|mailto:|\/|#)/i.test(url.trim());
const defaultLinkOpen =
  md.renderer.rules.link_open ??
  ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const t = tokens[idx]!;
  if (/^https?:/i.test(String(t.attrGet('href') ?? ''))) {
    t.attrSet('target', '_blank');
    t.attrSet('rel', 'noopener noreferrer');
  }
  return defaultLinkOpen(tokens, idx, options, env, self);
};

export const renderMarkdown = (source: string) => md.render(source);
