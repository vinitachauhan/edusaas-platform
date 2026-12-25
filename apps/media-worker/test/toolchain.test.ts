import { describe, expect, it } from 'vitest';
import { probeTool } from '../src/toolchain';

describe('probeTool', () => {
  it('detects an available tool', async () => {
    const node = await probeTool('node', ['--version']);
    expect(node.available).toBe(true);
    expect(node.version).toMatch(/^v\d+/);
  });

  it('reports a missing tool without throwing', async () => {
    expect((await probeTool('definitely-not-a-real-tool-xyz')).available).toBe(false);
  });
});
