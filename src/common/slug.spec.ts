import { slugify, withSlugSuffix } from './slug.js';

describe('slugify', () => {
  it('normalizes titles into URL slugs', () => {
    expect(slugify('Navedhana Night 2027!')).toBe('navedhana-night-2027');
  });

  it('adds a numeric suffix for collisions', () => {
    expect(withSlugSuffix('concert', 1)).toBe('concert');
    expect(withSlugSuffix('concert', 2)).toBe('concert-2');
  });
});
