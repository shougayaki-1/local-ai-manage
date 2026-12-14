import assert from 'node:assert/strict';
import test from 'node:test';
import { fixturePath } from './fixtures/fixture-path.ts';

test('CLI fixtures decode spaces, Unicode and literal percent escapes exactly once', () => {
  assert.equal(fixturePath('../src/cli.ts', 'file:///Application%20Support/日本%2520%23/test/a.ts'),
    '/Application Support/日本%20#/src/cli.ts');
});

test('CLI fixtures reject encoded separators and non-file URLs', () => {
  assert.throws(() => fixturePath('a%2Fb', import.meta.url), { code: 'ERR_INVALID_FILE_URL_PATH' });
  assert.throws(() => fixturePath('cli.ts', 'https://example.invalid/'), { code: 'ERR_INVALID_URL_SCHEME' });
});
