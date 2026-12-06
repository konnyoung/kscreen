import assert from 'node:assert/strict';
import test from 'node:test';
import { newerRelease } from '../src/release-update.js';

test('compares version components and links to the release on the project repository', () => {
  assert.deepEqual(newerRelease({ tag_name: 'v1.10.0', html_url: 'https://example.com' }, '1.9.9'), {
    version: '1.10.0',
    url: 'https://github.com/konnyoung/kscreen/releases/tag/v1.10.0'
  });
  assert.equal(newerRelease({ tag_name: 'v2.0.0' }, '1.99.99')?.version, '2.0.0');
});

test('skips equal, older, missing and unstable releases', () => {
  for (const release of [
    null, { tag_name: 'v1.9.9' }, { tag_name: 'v1.10.0' }, { tag_name: 'v1.10.0+build.2' },
    { tag_name: 'v1.11.0-beta.1' }, { tag_name: 'v1.11.0', draft: true },
    { tag_name: 'v1.11.0', prerelease: true }, { tag_name: 'latest' }
  ]) {
    assert.equal(newerRelease(release, '1.10.0'), null);
  }
});
