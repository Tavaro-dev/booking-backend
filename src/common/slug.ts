export function slugify(value: string): string {
  const slug = value
    .normalize('NFKD')
    .replace(/[^\w\s-]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  return slug.length > 0 ? slug.slice(0, 80) : 'item';
}

export function withSlugSuffix(base: string, attempt: number): string {
  if (attempt <= 1) {
    return base;
  }
  const suffix = `-${attempt}`;
  return `${base.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`;
}
