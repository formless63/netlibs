import { describe, expect, it } from 'bun:test';

import { renderResearchPrompt } from '../src/index.ts';
import { packet } from './fixtures.ts';

describe('research prompts', () => {
  it('tells an agent how to preserve identity, separate facts and price evidence, and return JSON only', () => {
    const p = packet();
    const prompt = renderResearchPrompt(p);
    expect(prompt).toContain(`{"id": "${p.id}", "contentHash": "${p.contentHash}"}`);
    expect(prompt).toContain('Never invent, change or merge ids or references.');
    expect(prompt).toContain('Never write 0 for an unknown price.');
    expect(prompt).toContain('Never report an asking price as sold.');
    expect(prompt).toContain('a fact has no confidence');
    expect(prompt).toContain('Return only the JSON document');
    expect(prompt).toContain('Result JSON Schema:');
    expect(prompt).toContain('https://catalog.example.com/items/42');
    expect(prompt.endsWith(`${JSON.stringify(p, null, 2)}`)).toBe(true);
  });

  it('lets the caller replace, remove and add sections', () => {
    const prompt = renderResearchPrompt(packet(), {
      audience: 'person',
      sections: { role: 'Research these lamps for the spring catalog.', estimates: null },
      extra: ['Use only public sources.'],
      includePacket: false,
    });
    expect(prompt.startsWith('Research these lamps for the spring catalog.')).toBe(true);
    expect(prompt).not.toContain('"estimates" with low');
    expect(prompt).not.toContain('Result JSON Schema:');
    expect(prompt).not.toContain('Research packet:');
    expect(prompt.endsWith('Use only public sources.')).toBe(true);
  });
});
