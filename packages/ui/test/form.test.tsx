import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Alert, TextField } from '../src/index';

describe('TextField', () => {
  it('labels the input and links hint and error to it', () => {
    const html = renderToStaticMarkup(
      <TextField label="Email" hint="Work email" error="Required" />,
    );
    const id = html.match(/<input id="([^"]+)"/)![1];
    expect(html).toContain(`<label for="${id}"`);
    expect(html).toContain(`aria-describedby="${id}-hint ${id}-error"`);
    expect(html).toContain('aria-invalid="true"');
  });
});

describe('Alert', () => {
  it('announces errors at once and other messages politely', () => {
    expect(renderToStaticMarkup(<Alert tone="error">x</Alert>)).toContain('role="alert"');
    expect(renderToStaticMarkup(<Alert>x</Alert>)).toContain('role="status"');
  });
});
