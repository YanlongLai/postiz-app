import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// LinkedIn stops serving old API versions, so every call must use the one constant.
const sources = [
  'linkedin.provider.ts',
  'linkedin.page.provider.ts',
  '../../track/providers/linkedin.pixel.provider.ts',
];

describe('LinkedIn-Version header', () => {
  it.each(sources)('uses LINKEDIN_API_VERSION everywhere in %s', (file) => {
    const code = readFileSync(join(__dirname, file), 'utf8');
    const values = [...code.matchAll(/'LinkedIn-Version':\s*([^,\n}]+)/g)].map(
      (match) => match[1].trim()
    );
    expect(values.length).toBeGreaterThan(0);
    expect(values.filter((value) => value !== 'LINKEDIN_API_VERSION')).toEqual(
      []
    );
  });
});
