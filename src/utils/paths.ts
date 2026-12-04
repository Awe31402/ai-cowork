import path from 'node:path';

/**
 * Normalize a project-relative path pattern for consistent advisory lock comparison.
 */
export function normalizeClaimPath(input: string): string {
  let normalized = input.trim().replace(/\\/g, '/');
  // Strip leading ./ or /
  normalized = normalized.replace(/^\.\/+/, '').replace(/^\/+/, '');
  // Collapse duplicate slashes
  normalized = normalized.replace(/\/+/g, '/');
  // Strip trailing slash (except root wildcard)
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized || '*';
}

/**
 * Normalize an absolute filesystem root path for project matching.
 */
export function normalizeProjectRoot(rootPath: string): string {
  return path.resolve(rootPath);
}

/**
 * Extract the static directory/file prefix before any glob metacharacter.
 */
function staticPrefix(pattern: string): { prefix: string; isGlob: boolean } {
  const wildcardIdx = pattern.search(/[*?[{]/);
  if (wildcardIdx === -1) {
    return { prefix: pattern, isGlob: false };
  }
  const before = pattern.slice(0, wildcardIdx).replace(/\/+$/, '');
  return { prefix: before, isGlob: true };
}

function isDirPrefix(parent: string, child: string): boolean {
  if (!parent) return true;
  return child === parent || child.startsWith(`${parent}/`);
}

/**
 * Returns true if two project-relative file/dir/glob patterns can overlap.
 * Intentionally conservative (prefers warning on possible overlap rather than silent clobber).
 */
export function claimPathsOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeClaimPath(aRaw);
  const b = normalizeClaimPath(bRaw);

  if (a === b) return true;
  if (a === '*' || a === '**' || b === '*' || b === '**') return true;

  const pa = staticPrefix(a);
  const pb = staticPrefix(b);

  // Neither has wildcards: overlap if identical or one is a parent directory of the other.
  if (!pa.isGlob && !pb.isGlob) {
    return isDirPrefix(pa.prefix, pb.prefix) || isDirPrefix(pb.prefix, pa.prefix);
  }

  // At least one has wildcards: compare static prefixes conservatively.
  if (!pa.prefix || !pb.prefix) return true;
  return isDirPrefix(pa.prefix, pb.prefix) || isDirPrefix(pb.prefix, pa.prefix);
}

/**
 * Extract @mentions from message text, merged with explicit mentions.
 */
export function extractMentions(body: string, explicit: string[] = []): string[] {
  const set = new Set<string>();
  for (const name of explicit) {
    const clean = name.trim().replace(/^@/, '');
    if (clean) set.add(clean);
  }
  const regex = /(?:^|[\s(])@([a-zA-Z0-9_-]{1,48})/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(body)) !== null) {
    set.add(match[1]);
  }
  return Array.from(set);
}
