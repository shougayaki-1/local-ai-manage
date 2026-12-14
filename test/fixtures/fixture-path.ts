import { fileURLToPath } from 'node:url';

export function fixturePath(relative: string, moduleURL: string) {
  return fileURLToPath(new URL(relative, moduleURL));
}
