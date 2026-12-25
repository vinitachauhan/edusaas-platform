import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Button } from '../src/index';

describe('Button', () => {
  it('defaults to type=button so it never submits forms by accident', () => {
    expect(renderToStaticMarkup(<Button>Save</Button>)).toContain('type="button"');
  });
});
