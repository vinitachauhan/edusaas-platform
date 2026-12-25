import { describe, expect, it } from 'vitest';
import {
  childKinds,
  groupDisplayName,
  kindAllowed,
  resolveTerminology,
  sanitizeOverrides,
} from '../src/terminology';
import { certificateText, renderCertificate, unknownPlaceholders } from '../src/certificates';

describe('terminology', () => {
  it('reads "Class 6 Section A" for a school and "JEE 2027 Morning Batch" for an institute', () => {
    const school = resolveTerminology('school');
    const coaching = resolveTerminology('coaching');
    expect(
      groupDisplayName(
        [
          { kind: 'class', name: '6' },
          { kind: 'section', name: 'A' },
        ],
        school,
      ),
    ).toBe('Class 6 Section A');
    expect(
      groupDisplayName(
        [
          { kind: 'course', name: 'JEE 2027' },
          { kind: 'batch', name: 'Morning' },
        ],
        coaching,
      ),
    ).toBe('JEE 2027 Morning Batch');
  });

  it('does not repeat a label already in the name', () => {
    const t = resolveTerminology('school');
    expect(groupDisplayName([{ kind: 'class', name: 'Class 8' }], t)).toBe('Class 8');
    expect(
      groupDisplayName([{ kind: 'batch', name: 'Evening batch' }], resolveTerminology('tuition')),
    ).toBe('Evening batch');
  });

  it('applies tenant overrides and ignores unknown or oversized values', () => {
    const t = resolveTerminology('school', {
      kinds: { class: { singular: 'Grade' }, nope: { singular: 'x' } },
      student: { singular: 'Learner' },
      evil: '<script>',
      term: { singular: 'x'.repeat(41) },
    });
    expect(groupDisplayName([{ kind: 'class', name: '6' }], t)).toBe('Grade 6');
    expect(t.student.singular).toBe('Learner');
    expect(t.term.singular).toBe('Term');
    expect(sanitizeOverrides({ evil: 1 })).toEqual({});
  });

  it('enforces the hierarchy order but lets levels be skipped', () => {
    const c = resolveTerminology('coaching');
    expect(kindAllowed(c, null, 'batch')).toBe(true);
    expect(kindAllowed(c, 'course', 'batch')).toBe(true);
    expect(kindAllowed(c, 'batch', 'course')).toBe(false);
    expect(kindAllowed(c, null, 'section')).toBe(false);
    expect(childKinds(resolveTerminology('school'), 'class')).toEqual(['section']);
    expect(resolveTerminology('individual').lite).toBe(true);
  });
});

describe('certificates', () => {
  it('fills values without letting them become markup', () => {
    const blocks = renderCertificate('# {{organisation.name}}\nName: **{{student.name}}**\n\n---', {
      'organisation.name': 'Green Valley',
      'student.name': '**Eve** <b>',
    });
    expect(blocks[0]).toEqual({ type: 'heading', spans: [{ text: 'Green Valley', bold: false }] });
    expect(blocks[1]).toEqual({
      type: 'paragraph',
      lines: [
        [
          { text: 'Name: ', bold: false },
          { text: '**Eve** <b>', bold: true },
        ],
      ],
    });
    expect(blocks[2]).toEqual({ type: 'signature' });
    expect(certificateText(blocks)).toContain('**Eve** <b>');
  });

  it('keeps an unmatched ** literal and reports unknown placeholders', () => {
    const [b] = renderCertificate('a **b', {});
    expect(b).toEqual({
      type: 'paragraph',
      lines: [
        [
          { text: 'a ', bold: false },
          { text: '**b', bold: false },
        ],
      ],
    });
    expect(unknownPlaceholders('{{student.name}} {{student.secret}}')).toEqual(['student.secret']);
  });
});
