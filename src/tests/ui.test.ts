import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Tests run from dist/tests: the repository root is two levels up.
const root = new URL('../../', import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8');

test('the settings page is a static custom UI shipped in the package', () => {
  const schema = JSON.parse(read('config.schema.json')) as { customUi?: boolean; pluginAlias: string };
  assert.equal(schema.customUi, true);
  const pkg = JSON.parse(read('package.json')) as { files: string[] };
  assert.ok(pkg.files.includes('homebridge-ui'));
  // No server script: the page needs no process of its own and no runtime dependency.
  assert.throws(() => read('homebridge-ui/server.js'));
  const script = read('homebridge-ui/public/settings.js');
  assert.match(script, new RegExp(`'${schema.pluginAlias}'`));
});

test('the settings page loads only its own script and writes no HTML', () => {
  const html = read('homebridge-ui/public/index.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1].trim());
  assert.deepEqual(scripts, ['src="settings.js"']);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handler');
  assert.doesNotMatch(html, /javascript:/i);
  for (const [tag] of html.matchAll(/<a\b[^>]*>/gi)) {
    assert.match(tag, /href="https:\/\/github\.com\/Mangadonf\/homebridge-intuis-energy[^"]*"/, tag);
    assert.match(tag, /rel="noopener noreferrer"/, tag);
  }
  const script = read('homebridge-ui/public/settings.js');
  assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|request\(/);
});
