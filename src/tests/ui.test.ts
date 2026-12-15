// Plugin settings page in the Homebridge UI (homebridge-ui/public): Settings and Support tabs.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

// Tests run from dist/tests: the repository root is two levels up.
const root = new URL('../../', import.meta.url);
const file = (path: string): URL => new URL(path, root);
const read = (path: string): string => readFileSync(file(path), 'utf8');
const html = read('homebridge-ui/public/index.html');
const uiJs = read('homebridge-ui/public/ui.js');

test('config.schema.json turns the custom UI on and keeps the schema form', () => {
  const schema = JSON.parse(read('config.schema.json')) as Record<string, unknown>;
  assert.equal(schema.customUi, true);
  assert.equal(schema.customUiPath, undefined, 'default homebridge-ui folder');
  assert.ok(schema.schema && schema.layout, 'the Settings tab shows the standard form');
  assert.match(uiJs, new RegExp(`'${String(schema.pluginAlias)}'`));
});

test('the custom UI ships in the npm package, without a server script', () => {
  const pkg = JSON.parse(read('package.json')) as { files: string[]; dependencies?: Record<string, string> };
  assert.ok(pkg.files.includes('homebridge-ui'));
  assert.equal(existsSync(file('homebridge-ui/server.js')), false);
  assert.equal(pkg.dependencies?.['@homebridge/plugin-ui-utils'], undefined);
});

test('index.html loads only its own script and has no inline handler', () => {
  const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)].map((m) => m[1].trim());
  assert.deepEqual(scripts, ['src="ui.js"']);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline event handler');
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /<(iframe|object|embed|form)\b/i);
});

test('the logo ships with the page, so no image is fetched from the internet', () => {
  assert.match(html, /<img src="logo.png"/);
  assert.ok(statSync(file('homebridge-ui/public/logo.png')).size < 100 * 1024);
  assert.doesNotMatch(html, /src="(https?:)?\/\//i);
});

test('every link opens in a new tab without opener and points to this project', () => {
  const links = [...html.matchAll(/<a\b([^>]*)>/gi)].map((m) => m[1]);
  assert.ok(links.length >= 4);
  for (const attrs of links) {
    assert.match(attrs, /href="https:\/\/github\.com\/Mangadonf\/homebridge-intuis-energy[^"]*"/, attrs);
    assert.match(attrs, /target="_blank"/, attrs);
    assert.match(attrs, /rel="noopener noreferrer"/, attrs);
  }
});

test('ui.js builds no HTML and makes no request', () => {
  assert.doesNotMatch(uiJs, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function|fetch\(|XMLHttpRequest|WebSocket|import\(|homebridge\.request\(/);
});

interface FakeElement {
  hidden: boolean;
  textContent?: string;
  classList: { toggle(c: string, on: boolean): void; contains(c: string): boolean };
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | undefined;
  addEventListener(type: string, fn: () => void): void;
  click(): void;
}

// Minimal DOM and homebridge object, enough to run ui.js.
function loadUi(options: { plugin?: unknown; config?: unknown[]; failConfig?: boolean } = {}) {
  const plugin = 'plugin' in options ? options.plugin : { installedVersion: '0.1.1' };
  const elements: Record<string, FakeElement> = {};
  for (const id of ['menuWrapper', 'menuSettings', 'menuSupport', 'pageSupport', 'pluginVersion']) {
    const classes = new Set<string>();
    const attrs: Record<string, string> = {};
    const listeners: Record<string, () => void> = {};
    elements[id] = {
      hidden: true,
      classList: { toggle: (c, on) => void (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) },
      setAttribute: (k, v) => { attrs[k] = v; },
      getAttribute: (k) => attrs[k],
      addEventListener: (type, fn) => { listeners[type] = fn; },
      click: () => listeners.click(),
    };
  }
  const calls: string[] = [];
  const updates: unknown[] = [];
  let ready: () => Promise<void> = async () => {};
  const homebridge = {
    plugin,
    addEventListener: (type: string, fn: () => Promise<void>) => { if (type === 'ready') ready = fn; },
    showSchemaForm: () => calls.push('show'),
    hideSchemaForm: () => calls.push('hide'),
    showSpinner: () => calls.push('spinner'),
    hideSpinner: () => calls.push('/spinner'),
    getPluginConfig: async () => {
      if (options.failConfig) throw new Error('offline');
      return options.config ?? [{ platform: 'IntuisEnergy', username: 'u' }];
    },
    updatePluginConfig: async (config: unknown) => { updates.push(config); calls.push('update'); return config; },
  };
  const document = { getElementById: (id: string) => elements[id] ?? null };
  vm.runInNewContext(uiJs, { homebridge, document });
  return { elements, calls, updates, ready: () => ready() };
}

test('opens on Settings, with the standard form shown', async () => {
  const { elements, calls, updates, ready } = loadUi();
  assert.deepEqual(calls, [], 'nothing happens before the UI is ready');
  await ready();
  assert.equal(elements.menuWrapper.hidden, false);
  assert.equal(elements.pageSupport.hidden, true);
  assert.deepEqual(calls, ['show']);
  assert.deepEqual(updates, [], 'an existing configuration is left alone');
  assert.equal(elements.menuSettings.getAttribute('aria-pressed'), 'true');
  assert.ok(elements.menuSettings.classList.contains('btn-primary'));
  assert.ok(elements.menuSupport.classList.contains('btn-outline-primary'));
});

test('Support hides the form and shows the guide; Settings brings the form back', async () => {
  const { elements, calls, ready } = loadUi();
  await ready();
  elements.menuSupport.click();
  assert.equal(elements.pageSupport.hidden, false);
  assert.equal(calls.at(-1), 'hide');
  assert.equal(elements.menuSupport.getAttribute('aria-pressed'), 'true');
  assert.equal(elements.menuSettings.getAttribute('aria-pressed'), 'false');
  elements.menuSettings.click();
  assert.equal(elements.pageSupport.hidden, true);
  assert.equal(calls.at(-1), 'show');
  assert.ok(elements.menuSettings.classList.contains('btn-primary'));
});

test('first use: creates an empty block so that the form appears, without saving', async () => {
  const { calls, updates, ready } = loadUi({ config: [] });
  await ready();
  assert.equal(JSON.stringify(updates), JSON.stringify([[{ platform: 'IntuisEnergy', name: 'Intuis Energy' }]]));
  assert.deepEqual(calls, ['show', 'update', 'spinner', '/spinner']);
  assert.doesNotMatch(uiJs, /savePluginConfig/, 'only the user saves');
});

test('a failed config read leaves the tabs working', async () => {
  const { elements, calls, ready } = loadUi({ failConfig: true });
  await ready();
  assert.equal(elements.menuWrapper.hidden, false);
  assert.deepEqual(calls, ['show']);
});

test('shows the installed version as text, and ignores anything that is not a version', async () => {
  const ok = loadUi();
  await ok.ready();
  assert.equal(ok.elements.pluginVersion.textContent, 'v0.1.1');
  assert.equal(ok.elements.pluginVersion.hidden, false);
  for (const plugin of [null, {}, { installedVersion: '<img src=x onerror=alert(1)>' }]) {
    const bad = loadUi({ plugin });
    await bad.ready();
    assert.equal(bad.elements.pluginVersion.hidden, true);
    assert.equal(bad.elements.pluginVersion.textContent, undefined);
  }
});
