import { describe, expect, it } from 'vitest';
import { decodeHeader, htmlToText, parseAddress, parseEmail } from '../src/index';

const crlf = (lines: string[]) => lines.join('\r\n');

describe('parseEmail', () => {
  it('reads a plain message', () => {
    const m = parseEmail(
      crlf([
        'From: "Asha Rao" <Asha.Rao@Example.test>',
        'To: help@support.example.test',
        'Subject: Fee receipt',
        'Message-ID: <abc@mail.example.test>',
        '',
        'How do I reprint a receipt?',
        '',
      ]),
    );
    expect(m).toEqual({
      from: 'asha.rao@example.test',
      fromName: 'Asha Rao',
      subject: 'Fee receipt',
      text: 'How do I reprint a receipt?',
      messageId: '<abc@mail.example.test>',
      automatic: false,
    });
  });

  it('prefers the plain part of multipart/alternative and decodes quoted-printable UTF-8', () => {
    const m = parseEmail(
      crlf([
        'From: parent@example.test',
        'Subject: =?UTF-8?B?4KSo4KSu4KS44KWN4KSk4KWH?= and =?utf-8?Q?caf=C3=A9?=',
        'Content-Type: multipart/alternative; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: quoted-printable',
        '',
        'Caf=C3=A9 fees are du=',
        'e today.',
        '--b1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>HTML version</p>',
        '--b1--',
      ]),
    );
    expect(m.subject).toBe('नमस्ते and café');
    expect(m.text).toBe('Café fees are due today.');
  });

  it('falls back to HTML as text, and ignores attachments in multipart/mixed', () => {
    const m = parseEmail(
      crlf([
        'From: Teacher <t@example.test>',
        'Subject: Timetable',
        'Content-Type: multipart/mixed; boundary=outer',
        '',
        '--outer',
        'Content-Type: text/html; charset=iso-8859-1',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from(
          '<style>p{}</style><p>Period&nbsp;3 is <b>wrong</b></p><p>Na\xefve</p>',
          'latin1',
        ).toString('base64'),
        '--outer',
        'Content-Type: text/plain',
        'Content-Disposition: attachment; filename="notes.txt"',
        '',
        'secret attachment text',
        '--outer--',
      ]),
    );
    expect(m.text).toBe('Period 3 is wrong\nNaïve');
    expect(m.fromName).toBe('Teacher');
  });

  it('marks auto-replies, bounces and bulk mail as automatic', () => {
    const base = ['From: a@example.test', 'Subject: x'];
    expect(parseEmail(crlf([...base, 'Auto-Submitted: auto-replied', '', 'away'])).automatic).toBe(
      true,
    );
    expect(parseEmail(crlf([...base, 'Auto-Submitted: no', '', 'hi'])).automatic).toBe(false);
    expect(parseEmail(crlf([...base, 'Precedence: bulk', '', 'news'])).automatic).toBe(true);
    expect(
      parseEmail(crlf([...base, 'Content-Type: multipart/report; boundary=r', '', '--r--']))
        .automatic,
    ).toBe(true);
  });

  it('unfolds headers and reads raw UTF-8 bytes', () => {
    const raw = Buffer.from(
      crlf(['From: José <jose@example.test>', 'Subject: a long', '  subject line', '', 'olá']),
      'utf8',
    );
    const m = parseEmail(raw);
    expect(m.fromName).toBe('José');
    expect(m.subject).toBe('a long subject line');
    expect(m.text).toBe('olá');
  });

  it('copes with no sender, no body and LF line endings', () => {
    const m = parseEmail('Subject: hi\n\n');
    expect(m.from).toBeNull();
    expect(m.text).toBe('');
    expect(m.messageId).toBeNull();
  });
});

describe('helpers', () => {
  it('parses address forms', () => {
    expect(parseAddress('x@y.test')).toEqual({ address: 'x@y.test', name: null });
    expect(parseAddress('x@y.test (Ravi)')).toEqual({ address: 'x@y.test', name: 'Ravi' });
    expect(parseAddress('"Rao, A." <A@Y.test>')).toEqual({ address: 'a@y.test', name: 'Rao, A.' });
    expect(parseAddress('nobody')).toBeNull();
  });

  it('leaves unknown charsets readable and plain text alone', () => {
    expect(decodeHeader('=?x-unknown?Q?abc?=')).toBe('abc');
    expect(decodeHeader('plain')).toBe('plain');
  });

  it('converts HTML entities and breaks', () => {
    expect(htmlToText('a<br>b &amp; c &#169; &#x263A;')).toBe('a\nb & c © ☺');
  });
});
