/* homebridge-intuis-energy: plugin settings page in the Homebridge UI.
 *
 * Two tabs above the form: "Settings" shows the standard form that Homebridge builds from config.schema.json, "Support" shows the static user guide in
 * index.html. No network request, no server script, no HTML built from strings: this file only toggles what is already in the page.
 */
'use strict';

(() => {
  const PLATFORM = 'IntuisEnergy';
  const TABS = { settings: 'menuSettings', support: 'menuSupport' };

  function paintTabs(active) {
    for (const [name, id] of Object.entries(TABS)) {
      const button = document.getElementById(id);
      if (!button) continue;
      const on = name === active;
      button.classList.toggle('btn-primary', on);
      button.classList.toggle('btn-outline-primary', !on);
      button.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function showSettings() {
    paintTabs('settings');
    document.getElementById('pageSupport').hidden = true;
    homebridge.showSchemaForm();
  }

  function showSupport() {
    paintTabs('support');
    homebridge.hideSchemaForm();
    document.getElementById('pageSupport').hidden = false;
  }

  // Installed version under the logo, as plain text (textContent, never parsed as HTML).
  function showVersion() {
    const version = homebridge.plugin && homebridge.plugin.installedVersion;
    const badge = document.getElementById('pluginVersion');
    if (!badge || typeof version !== 'string' || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(version)) return;
    badge.textContent = `v${version}`;
    badge.hidden = false;
  }

  // The Homebridge UI draws the form only once a config block exists. On first use (plugin not configured yet), create an empty
  // block: nothing is written to config.json until the user presses Save. Homebridge UI 5.x does not redraw by itself after that,
  // so toggle its spinner once to make it redraw, and the form appears.
  async function prepareFirstUse() {
    const config = await homebridge.getPluginConfig();
    if (!Array.isArray(config) || config.length > 0) return;
    await homebridge.updatePluginConfig([{ platform: PLATFORM, name: 'Intuis Energy' }]);
    homebridge.showSpinner();
    homebridge.hideSpinner();
  }

  homebridge.addEventListener('ready', async () => {
    showVersion();
    document.getElementById(TABS.settings).addEventListener('click', showSettings);
    document.getElementById(TABS.support).addEventListener('click', showSupport);
    document.getElementById('menuWrapper').hidden = false;
    showSettings();
    try {
      await prepareFirstUse();
    } catch {
      // Leave the page as it is: the form shows as soon as a configuration exists.
    }
  });
})();
