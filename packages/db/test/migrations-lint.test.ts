import { describe, expect, it } from 'vitest';
import { LAUNCH_BASELINE, lintMigration } from '../src/migrations-lint';

const after = '2027_01_05_0001_example';
const rules = (text: string, name = after) => lintMigration(name, text).map((f) => f.rule);
const up = (body: string) =>
  `export async function up(db) {\n  await sql\`${body}\`.execute(db);\n}\nexport async function down(db) {\n  await sql\`drop table app.x\`.execute(db);\n}\n`;

describe('migrations lint (ADR 0015 section 6)', () => {
  it('leaves migrations up to the launch baseline alone', () => {
    expect(rules(up('alter table app.x drop column y'), LAUNCH_BASELINE)).toEqual([]);
  });

  it('accepts expand-only changes', () => {
    expect(rules(up('alter table app.x add column note text'))).toEqual([]);
    expect(rules(up('alter table app.x add column n int not null default 0'))).toEqual([]);
    expect(rules(up('create index concurrently x_idx on app.x (a)'))).toEqual([]);
    expect(rules(up('alter table app.x add constraint x_ck check (a > 0) not valid'))).toEqual([]);
  });

  it('flags changes that break the release still serving', () => {
    expect(rules(up('alter table app.x drop column y'))).toContain('drop-column');
    expect(rules(up('alter table app.x rename column a to b'))).toContain('rename');
    expect(rules(up('alter table app.x alter column a type bigint'))).toContain('alter-type');
    expect(rules(up('alter table app.x alter column a set not null'))).toContain('set-not-null');
    expect(rules(up('alter table app.x add column n int not null'))).toContain(
      'not-null-without-default',
    );
    expect(rules(up('create index x_idx on app.x (a)'))).toContain('index-not-concurrent');
    expect(
      rules(up('alter table app.x add constraint x_fk foreign key (a) references app.y (id)')),
    ).toContain('validate-inline');
    expect(rules(up("insert into app.x values ('caf\u00e9')"))).toContain('ascii-only');
  });

  it('ignores the down migration and comments, and honours an allow marker', () => {
    expect(rules(up('select 1'))).toEqual([]);
    expect(rules(`// we never drop column here\n${up('select 1')}`)).toEqual([]);
    expect(
      rules(
        `// migrations-lint: allow drop-column (contract step, old code gone)\n${up('alter table app.x drop column y')}`,
      ),
    ).toEqual([]);
  });
});
