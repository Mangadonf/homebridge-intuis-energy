<div align="center">

<img src="https://raw.githubusercontent.com/Mangadonf/homebridge-intuis-energy/main/images/logo.png" alt="Intuis Energy logo" width="200">

# Homebridge Intuis Energy

[![certified-by-homebridge](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/homebridge/plugins/latest/assets/badges/homebridge-intuis-energy.json&style=for-the-badge&logo=homebridge&logoColor=white)](https://github.com/homebridge/plugins/wiki/Certified-by-Homebridge)
[![Latest version](https://img.shields.io/npm/v/homebridge-intuis-energy/latest?style=for-the-badge&labelColor=555&color=F28130&logo=npm&logoColor=white&label=latest%20version)](https://www.npmjs.com/package/homebridge-intuis-energy)
[![CI](https://img.shields.io/github/actions/workflow/status/Mangadonf/homebridge-intuis-energy/ci.yml?branch=main&style=for-the-badge&labelColor=555&logo=githubactions&logoColor=white&label=CI)](https://github.com/Mangadonf/homebridge-intuis-energy/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/Mangadonf/homebridge-intuis-energy?style=for-the-badge&labelColor=555&color=F28130&label=license)](https://github.com/Mangadonf/homebridge-intuis-energy/blob/main/LICENSE)

[![CodeQL](https://img.shields.io/github/actions/workflow/status/Mangadonf/homebridge-intuis-energy/codeql.yml?branch=main&style=for-the-badge&labelColor=555&logo=github&logoColor=white&label=CodeQL)](https://github.com/Mangadonf/homebridge-intuis-energy/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://img.shields.io/ossf-scorecard/github.com/Mangadonf/homebridge-intuis-energy?style=for-the-badge&labelColor=555&label=OpenSSF%20Scorecard)](https://scorecard.dev/viewer/?uri=github.com/Mangadonf/homebridge-intuis-energy)
[![OpenSSF Best Practices](https://img.shields.io/cii/level/18218?style=for-the-badge&labelColor=555&label=OpenSSF%20Best%20Practices)](https://www.bestpractices.dev/projects/18218)

## See how much electricity your Intuis heaters and water heater use, right in Apple Home, with [Homebridge](https://homebridge.io).

</div>

---

A [Homebridge](https://homebridge.io) plugin that brings the **electricity consumption** of **Intuis** heaters and water heaters (Muller Intuitiv with Netatmo) into **Apple Home's Energy section**, over **Matter** (iOS 27+).

One energy sensor per heated room and one per water heater, plus the Intuis meter manager as the whole-home meter, with the energy used (kWh) and an average power (W), read from the Intuis cloud.

The plugin is **read-only**. It asks Intuis for a read-only token, never sends a command to your heaters, and publishes no HomeKit accessory.

> **A companion to the native Intuis HomeKit integration, not a replacement.** Intuis heaters already appear in Apple Home through their own HomeKit support, for heating control. That integration does not show consumption. This plugin adds only that: energy sensors, next to the native accessories, without touching them.

> **Built with AI, openly.** This plugin was vibe-coded with [Claude](https://claude.ai) (Anthropic). I described the goal, tested and reviewed the result, while Claude wrote most of the code, the tests and this documentation. Read the code, check the [Security](#security) section and report anything odd.

> **Status:** stable. Tested on a real Intuis account (Homebridge 2.5 with Matter, radiators, two water heaters and a meter manager) and against a simulated Intuis cloud in the test suite. Reports from other setups are welcome.

---

## Contents

- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Step 1: check your Intuis account](#step-1-check-your-intuis-account)
- [Step 2: install the plugin](#step-2-install-the-plugin)
- [Step 3: configure](#step-3-configure)
- [Step 4: add the Matter bridge to Apple Home](#step-4-add-the-matter-bridge-to-apple-home)
- [Configuration reference](#configuration-reference)
- [Using it in Apple Home](#using-it-in-apple-home)
- [Behaviour details](#behaviour-details)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Known limitations](#known-limitations)
- [Security](#security)
- [Development](#development)
- [Credits](#credits)
- [Disclaimer](#disclaimer)
- [License](#license)

---

## Features

**Energy in Apple Home**

| Apple Home (Energy section) | Intuis |
|---|---|
| One **electrical sensor** per heated room | room consumption (all radiators of the room, summed by Intuis) |
| One **electrical sensor** per water heater | Aqua Manager module (`NMW`) consumption |
| One **contact sensor** "Off-peak hours" | Meter manager tariff period: **closed during off-peak hours (HC)**, open during peak hours (HP). For automations, e.g. start the water heater or charge a car in off-peak hours |
| One **electrical meter** for the whole home | Meter manager (`NMT`, *Manager compteur*) at the electricity meter, shown by Apple Home as the home's consumption |
| **Energy (kWh)**, cumulative | hourly (or 30 / 5 min) measures, whatever the tariff (base, peak / off-peak) |
| **Power (W)** (optional) | average over the latest measured slot; for the whole-home meter, over the last 4 hours, because the meter manager counts whole kWh (a 1-hour average could only read 0, 1, 2… kW) |

**Reliability**
- The energy counter never goes back, even after a restart or a late correction of Intuis data.
- Each poll reads the last hours again, so data that arrives late is still counted, once.
- Each new period is sent with its start and end time, so Apple Home files it at the right time.
- After a long stop or outage, the missed energy is read again, up to 30 days back.
- New and renamed rooms and water heaters are picked up once a day, without a restart.
- Automatic token renewal, retries with backoff on HTTP 429 and 5xx, fallback to the second Intuis cluster.

**Security**
- Read-only token (`read_muller` scope), read calls only, no HomeKit accessory.
- Talks only to the Intuis cloud over HTTPS, refuses redirects, caps response sizes.
- No runtime dependency, signed npm provenance, hardened CI. See [Security](#security).

## How it works

```
 Apple Home › Energy
            ▲  Matter (ElectricalSensor, ElectricalMeter, ContactSensor)
            │
 Homebridge ── homebridge-intuis-energy
            │  HTTPS, read-only token
            ▼
 Intuis cloud (app.muller-intuitiv.net) ── homesdata, homestatus, gethomemeasure, getroommeasure
            ▲
            │
 Intuis gateway ── radiators, water heater, meter manager ── native HomeKit integration (unchanged)
```

- Intuis measures consumption **per room**, not per radiator, and per water heater module.
- The plugin polls the cloud every 15 minutes by default and turns the measures into a cumulative counter.
- Apple Home reads that counter and the power over Matter. What it shows of them depends on your region (see [Using it in Apple Home](#using-it-in-apple-home)).

## Requirements

| | |
|---|---|
| Intuis | An **Intuis Connect** (or Muller Intuitiv) account, with connected radiators, a water heater or a meter manager |
| Homebridge | **2.5 or later**, with **Matter enabled** on the bridge that runs the plugin |
| Node.js | 20, 22, 24 or 26 |
| Apple | iOS / iPadOS / macOS **27** or later, and a home hub (HomePod or Apple TV) |

## Step 1: check your Intuis account

Before touching Homebridge, check that the Intuis cloud returns your consumption:

```bash
git clone https://github.com/Mangadonf/homebridge-intuis-energy.git
cd homebridge-intuis-energy
npm ci --ignore-scripts && npm run build
 INTUIS_USERNAME='you@example.com' INTUIS_PASSWORD='password' npm run probe
```

The probe is a development tool: it lives in the repository only and is not part of the npm package, so the installed plugin never reads environment variables. It logs in read-only, lists your homes, rooms and modules, then the energy of the last 24 hours. It never prints the password or a token. The leading space keeps the command out of your shell history (bash with `HISTCONTROL=ignorespace`).

## Step 2: install the plugin

In the Homebridge UI, open **Plugins**, search for `homebridge-intuis-energy` and install it. Or from the command line:

```bash
npm install -g homebridge-intuis-energy
```

## Step 3: configure

Fill in your Intuis Connect email and password in the plugin settings (**Settings** tab). The **Support** tab of the same window has a short user guide.

**Recommended: run the plugin in its own child bridge, with Matter enabled.** In `config.json`:

```json
{
  "platform": "IntuisEnergy",
  "username": "you@example.com",
  "password": "your-password",
  "_bridge": {
    "username": "0E:AA:BB:CC:DD:EE",
    "port": 51920,
    "matter": { "port": 5541 }
  }
}
```

Restart the plugin and check the log:

```
Home "Maison" (homeId 5f…), read-only Intuis connection.
Device: Living room (Radiators (2))
Device: Utility room (Water heater)
Device: Home meter (Meter manager)
Device: Off-peak hours (now peak)
Reading energy every 15 min (scale 1hour, 3 device(s)).
```

## Step 4: add the Matter bridge to Apple Home

1. In the Home app: **+ › Add Accessory**, then scan the child bridge's **Matter** QR code (shown in the Homebridge UI and in the log, with a manual pairing code).
2. The sensors appear in **Home › Energy**.
3. The first poll only covers the last hours. The history then builds up poll after poll.

## Configuration reference

| Key | Type | Default | Description |
|---|---|---|---|
| `name` | string | `Intuis Energy` | Platform name in the Homebridge logs. |
| `username` | string | **required** | Intuis Connect email. |
| `password` | string | **required** | Intuis Connect password. |
| `homeId` | string | first home | Only if the account has several homes. |
| `pollInterval` | integer | `15` | Minutes between two energy reads (5 to 1440). The off-peak sensor has its own 5-minute read. |
| `scale` | string | `1hour` | Resolution asked from Intuis: `1hour`, `30min` or `5min`. |
| `lookbackHours` | integer | `36` | Window read again at each poll to catch late data (2 to 72). A longer break is caught up on its own, up to 30 days back. |
| `exposePower` | boolean | `true` | Publish an average power (W). |
| `exposeMeter` | boolean | `true` | Publish the meter manager (`NMT`) as the whole-home meter. |
| `exposeOffPeak` | boolean | `true` | Publish the "Off-peak hours" contact sensor (closed in off-peak hours). Needs a meter manager on a peak / off-peak contract. |
| `excludeRooms` | string[] | | Rooms to ignore (name or ID), with their water heater if they have one. |
| `namePrefix` | string | | Prefix of the names in Apple Home, for example `Energy `. |
| `clientId` / `clientSecret` | string | Intuis Connect app | Advanced: leave empty. |
| `debug` | boolean | `false` | Log the details of each poll, and the meter manager's peak / off-peak indexes when they change. |

Full example:

```json
{
  "platform": "IntuisEnergy",
  "username": "you@example.com",
  "password": "your-password",
  "pollInterval": 15,
  "scale": "1hour",
  "exposePower": true,
  "exposeMeter": true,
  "exposeOffPeak": true,
  "excludeRooms": ["Garage"],
  "namePrefix": "Energy "
}
```

## Using it in Apple Home

- **Energy section:** open the Home app and tap **Energy**. **All Home** shows the power of the whole home. Tap it to see the whole-home meter, each room and each water heater, with their power (W).
- **Usage charts depend on Apple, not on this plugin.** Apple Home can also show a **Usages** section, with consumption charts in kWh. It did not appear in France when checked in December 2026, although the plugin sends the energy counters.
- **Off-peak hours:** the "Off-peak hours" contact sensor can trigger automations ("when Off-peak hours closes", "when it opens"). It is a sensor only: it controls nothing.
- **No room tile:** Apple Home shows no tile for an electrical sensor behind a bridge. This is how Apple handles bridged electrical sensors, not a plugin issue.
- **Native accessories unchanged:** keep controlling your heaters from their native Intuis accessories.

## Behaviour details

- **Late data:** Intuis publishes measures with a delay, from tens of minutes to several hours, sometimes a day. Each poll reads the last `lookbackHours` again; a slot is counted at its highest value, once.
- **Tariffs:** Intuis files measures under a type that depends on your contract (`sum_energy_elec`, `$0`, `$1`, `$2`). The plugin reads them all and takes the right total, never a double count.
- **Restarts and breaks:** counters are saved in `intuis-energy.json` in the Homebridge storage folder, so a restart neither loses nor double counts energy. After a break longer than `lookbackHours`, each device is read again from its last successful read, up to 30 days back. The total is right; Apple Home may show the energy of the break at the time it was caught up.
- **New and renamed devices:** the account is read again once a day. A new room or water heater is published and a new name is sent to Apple Home, which may keep a name you changed there. A new meter manager needs a restart for its off-peak sensor.
- **Updates and rooms:** a plugin update keeps every accessory, so the rooms and automations you set in Apple Home stay. If a device is missing from the Intuis answer at startup, its accessory is kept and removed only if it is still missing a day later. You would have to set rooms again only after removing the bridge from Apple Home, resetting its Matter pairing, or excluding a room and adding it back.
- **Power:** average over the latest finished slot; for the whole-home meter, over the last 4 hours. It is not shown when the latest data is older than 24 hours.
- **Off-peak sensor:** read from the meter manager's live status (`homestatus`) every 5 minutes, whatever `pollInterval` is, so it follows the switch with up to about 5 minutes of delay. Only published when the meter manager reports a peak / off-peak period (`hp` / `hc`). Its battery level is not used (the meter manager is usually USB powered).
- **Rooms:** one sensor per room with a radiator (`NMH`) or relay (`NMR`), one per water heater (`NMW`), and one Matter **electrical meter** for the meter manager (`NMT`), which measures the whole home. A room that Intuis says has no measuring device is logged and no longer queried.

## Troubleshooting

| Log message | Cause and fix |
|---|---|
| `Missing "username" or "password" in config` | Fill in both fields. |
| `Matter is not enabled on this bridge…` | Enable Matter on the bridge or child bridge that runs the plugin, then restart. |
| `Startup failed: Authentication refused (HTTP 400/401). Retrying in 60 min…` | Wrong email or password, or the account cannot get a read-only token. Run the probe (Step 1) to check, fix the settings and restart. A refused login is retried only once an hour, so the Intuis account is never locked. |
| `Startup failed: Intuis refused the app client ID and secret (… invalid_client)…` | Intuis changed the client ID and secret of its mobile app, which the plugin uses to sign in (see [Known limitations](#known-limitations)). Your password is not the cause. Update the plugin; until a fixed version is out, you can set the new values as **Client ID** and **Client secret** in the advanced settings. |
| `Startup failed: …. Retrying in N min.` | No network or Intuis cloud down when Homebridge started. The plugin retries on its own after 1, 5, 15, then every 30 minutes. |
| `Startup failed: No home found on this Intuis account…` | Intuis returned no home. The plugin tries again on its own; if it lasts, check in the Intuis app that this account has a home. |
| `Home … not found` | `homeId` does not exist. Use one of the IDs listed in the same message. |
| `…: Intuis has no measuring device in this room` | Usually a pilot-wire room without consumption data. Add it to `excludeRooms`. |
| `Meter status read failed…` | Intuis cloud unreachable. The off-peak sensor keeps its last state (also when this happens at startup) and is read again 5 minutes later. An outage is logged once, not at every read. |
| `The meter manager did not report its tariff period…` | The meter manager is missing from the Intuis answer, or listed without its tariff, for example when the gateway is offline after a power cut. The off-peak sensor stays in Apple Home with its last state and is read again 5 minutes later. |
| `Meter manager: no peak/off-peak period reported…` | Your contract has no peak / off-peak hours, or the meter manager does not report them. There is no off-peak sensor in that case. |
| `Missing from the Intuis account: …` | A device published before was not in the Intuis answer at startup. It is kept in Apple Home, and removed only if it is still missing a day later. Nothing to do if you removed it yourself; otherwise check it in the Intuis app. |
| `Reading the rooms and devices again failed…` | The daily check for new and renamed devices failed. It is tried again 24 hours later; restart the plugin to do it now. |
| `Catching up after a long break…` | Not an error: the energy missed during a long stop or outage is being counted. |
| `Energy read failed…` | Intuis cloud unreachable or rate limiting, or Intuis now refuses the sign-in (for example after a password change): the end of the message says which. The next poll retries automatically and reads the missed hours again. An outage is logged once, not at every poll. |

**A sensor stays at 0 kWh.** Check with the probe (Step 1) that Intuis returns data for that room. Pilot-wire rooms may return nothing.

**Reporting a bug:** enable `debug`, reproduce, and attach the relevant log lines to an [issue](https://github.com/Mangadonf/homebridge-intuis-energy/issues). Remove your email, home and room names first.

## FAQ

**Does it change anything on my Intuis heaters or in the Intuis app?** No. The token is read-only and the plugin only reads.

**Does it replace the native Intuis HomeKit accessories?** No. It adds energy sensors and an off-peak hours sensor only. Keep the native accessories for heating control.

**Is it real time?** No. Intuis publishes measures with a delay. The plugin shows what Intuis knows.

**Why per room and not per radiator?** Intuis measures per room.

**Why Matter and not HomeKit (HAP)?** Apple Home shows energy only for Matter devices that report electrical measurements (iOS 27+).

**Was this written by AI?** Largely, yes: it was vibe-coded with Claude. See the note at the top of this page.

## Known limitations

- **Unofficial API.** Intuis has no public API: the plugin uses the one of the mobile app, like the Home Assistant and Jeedom integrations. Intuis can change it without notice.
- **App client ID and secret.** To sign in, the plugin uses the OAuth client ID and secret of the Intuis Connect mobile app, like the other community integrations (Intuis offers no developer registration). If Intuis ever changes them, sign-in stops working for every user of the plugin until it is updated. The log then says so clearly (`Intuis refused the app client ID and secret`), and the new values can be set in the advanced settings (`clientId` / `clientSecret`) in the meantime.
- The read-only `read_muller` token, the water heater and the meter manager measures have been checked on one real account; other contracts or module types may behave differently.
- Apple Home may not show the **Usages** charts (kWh history) in your region. They did not appear in France when checked in December 2026.
- Some pilot-wire rooms report no consumption.
- Power (W) is an average over a slot, not an instantaneous reading.
- The off-peak sensor follows the cloud status, so it changes up to about 5 minutes after the cloud reports the switch.
- The first poll after installation only covers the last `lookbackHours`: older history is not imported into Apple Home.

## Security

- **Least privilege:** read-only token (`read_muller` scope), read calls only (`homesdata`, `homestatus`, `gethomemeasure`, `getroommeasure`). No command is ever sent to your heaters or water heater, and no HomeKit accessory is published.
- **Least data:** the plugin talks only to the two Intuis hosts, over HTTPS, and sends nothing anywhere else. No telemetry.
- **Credentials:** the password stays in your Homebridge `config.json`; tokens live in memory only. Neither is ever logged, nor are API answers. Use a password dedicated to Intuis.
- **Transport:** HTTPS only with standard certificate checks. Redirects are refused, so the password or token can never be forwarded to another host. Response sizes are capped.
- **Untrusted cloud data:** every answer is validated before use. Ids must be short plain ids, names and tariff codes are stripped of control characters (no forged log lines, no terminal escapes), numbers are bounded, and property-based fuzz tests feed thousands of hostile answers to every parser.
- **Local data:** `intuis-energy.json` (energy counters, no credential), readable by the Homebridge user only.
- **Supply chain:**
  - no runtime dependency; dev dependencies locked with exact versions in `package-lock.json`;
  - install scripts are disabled;
  - releases are built by GitHub Actions through **npm trusted publishing** (OIDC, no stored token) with **signed provenance**, then **staged**: npm scans them for malware and the maintainer approves each one with 2FA;
  - every GitHub Action is pinned to a commit SHA, workflows use least-privilege permissions, and CodeQL, Dependabot, dependency review and OpenSSF Scorecard run continuously.
- **Verify what you install:**
  ```bash
  npm audit signatures
  ```
  With npm 10 (Node 20 and 22), a single "invalid attestation" on a random package can be a known false positive ([sigstore/sigstore-js#1752](https://github.com/sigstore/sigstore-js/issues/1752)): run the command again. A package that is really tampered with fails every time.
  The npm page of each version also shows a **Provenance** section that links to the exact commit and workflow run that built it.

To report a vulnerability, see [SECURITY.md](SECURITY.md). Do not open a public issue.

## Development

```bash
git clone https://github.com/Mangadonf/homebridge-intuis-energy.git
cd homebridge-intuis-energy
npm ci
npm test
```

`npm test` compiles the TypeScript sources (`src/`) and runs the tests (`node --test`, with `fast-check` property-based fuzz tests in `src/tests/fuzz.test.ts`).

To try local changes in Homebridge, run `npm pack`, then `npm install ./homebridge-intuis-energy-<version>.tgz` in your Homebridge storage directory.

Pull requests are welcome. Please include tests for behaviour changes.

**Releasing (maintainer):**
1. Bump `version` in `package.json` and `package-lock.json`, and `PLUGIN_VERSION` in `src/settings.ts` (a test checks that they match), then update `CHANGELOG.md`.
2. Create a GitHub release with a `v<version>` tag; mark versions such as `1.0.0-beta.2` as pre-releases.
3. Approve the run in the `npm` environment. The **Publish** workflow checks the tag, runs the tests and **stages** the package on npm under the `latest` tag, or the `beta` tag for a pre-release.
4. After npm's automated malware scan, approve the staged version with 2FA on npmjs.com (or `npm stage approve`).

See [CHANGELOG.md](CHANGELOG.md) for the release history.

## Credits

- [intuis-connect](https://github.com/antoine-pyre/intuis-connect) (Home Assistant) and [Opaland/Netatmo](https://github.com/Opaland/Netatmo): their notes on the Intuis API made this plugin possible.
- [Homebridge](https://homebridge.io) and its community, for Matter support in Homebridge 2.
- Code, tests and documentation written with [Claude](https://claude.ai) by Anthropic; designed, tested and maintained by [Mangadonf](https://github.com/Mangadonf).

## Disclaimer

This is an independent project, not affiliated with or endorsed by Intuis, Muller, Groupe Atlantic, Netatmo or Apple Inc. Intuis, Muller Intuitiv and Netatmo are trademarks of their respective owners; HomeKit, Apple Home and Matter are trademarks of Apple Inc. and the Connectivity Standards Alliance.

This software is provided "as is", without warranty of any kind (see [LICENSE](LICENSE)). Figures come from the Intuis cloud and may differ from your electricity meter: use your supplier's bill as the reference.

## License

[MIT](LICENSE) © 2026 Antonio Freitas (Mangadonf)
