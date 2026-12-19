import { access } from 'node:fs/promises';

/** Whether a path exists and can be read, without throwing. */
export async function fileExists(filePath: string | null | undefined): Promise<boolean> {
  if (!filePath) return false;
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
