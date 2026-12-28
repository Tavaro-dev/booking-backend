import { Transform } from 'class-transformer';

/** Drops spaces around what was typed before it is checked, so only spaces counts as nothing. */
export const Trim = () => Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));
