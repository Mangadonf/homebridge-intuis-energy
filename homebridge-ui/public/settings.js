/*
 * Homebridge Intuis Energy: tabs of the settings page.
 *
 * "Settings" shows the form that the Homebridge UI builds from config.schema.json (homebridge.showSchemaForm),
 * "Support" hides it and shows the user guide. The script reads no secret, sends no request of its own
 * and writes no HTML: it only toggles visibility.
 */
'use strict';

(() => {
  const PLATFORM = 'IntuisEnergy';

  const tabs = {
    settings: { button: document.getElementById('tabSettings'), page: document.getElementById('pageSettings') },
    support: { button: document.getElementById('tabSupport'), page: document.getElementById('pageSupport') },
  };

  function show(name) {
    for (const [key, tab] of Object.entries(tabs)) {
      const active = key === name;
      tab.page.hidden = !active;
      tab.button.classList.toggle('btn-primary', active);
      tab.button.classList.toggle('btn-outline-primary', !active);
      tab.button.setAttribute('aria-selected', String(active));
    }
    if (name === 'settings') {
      homebridge.showSchemaForm();
    } else {
      homebridge.hideSchemaForm();
    }
  }

  async function start() {
    // The Homebridge UI draws the form only once a config block exists: on first use, create an empty one.
    // It is written to config.json only when the user presses Save.
    const config = await homebridge.getPluginConfig();
    const firstUse = config.length === 0;
    if (firstUse) {
      await homebridge.updatePluginConfig([{ platform: PLATFORM, name: 'Intuis Energy' }]);
    }
    tabs.settings.button.addEventListener('click', () => show('settings'));
    tabs.support.button.addEventListener('click', () => show('support'));
    show('settings');
    if (firstUse) {
      // The Homebridge UI does not redraw by itself once the new block is there (Homebridge UI 5.x):
      // toggling its spinner makes it redraw, and the form appears.
      homebridge.showSpinner();
      homebridge.hideSpinner();
    }
  }

  homebridge.addEventListener('ready', () => {
    start().catch(() => {
      // Never leave the page without a form: fall back to the standard settings.
      homebridge.showSchemaForm();
    });
  });
})();
