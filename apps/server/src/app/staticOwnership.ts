import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { prisma } from '../lib/db.js';
import { artifactsDir, resumesDir } from '../lib/config.js';

/** Authorize the decoded path used by the static route, never a raw URL prefix. */
export async function ownsStaticFile(userId: string, kind: 'artifact' | 'resume', relative: string): Promise<boolean> {
  const parts = relative.split('/');
  if (!relative || parts.some((part) => !part || part === '.' || part === '..') || /[\\\0]/.test(relative)) return false;
  const root = kind === 'artifact' ? artifactsDir : resumesDir;
  const target = path.resolve(root, relative);
  // Do not follow a symlink to a different user's file (even within the root).
  const actual = await realpath(target).catch(() => null);
  const realRoot = await realpath(root).catch(() => null);
  if (!actual || !realRoot || actual !== path.join(realRoot, relative)) return false;
  if (kind === 'artifact') {
    if (parts.length < 2) return false;
    return !!await prisma.application.findFirst({
      where: { id: parts[0], profile: { userId } }, select: { id: true },
    });
  }
  return !!await prisma.resumeFile.findFirst({
    where: { path: target, profile: { userId } }, select: { id: true },
  });
}
