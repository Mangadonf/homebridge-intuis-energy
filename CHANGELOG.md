# Changelog

## 0.3.3 (2026-12-29)

This release fixes the points found by Homebridge's code review of 0.3.2.

- **The off-peak sensor is no longer removed when the meter manager is missing from the Intuis answer at startup**, for example when the gateway is offline after a power cut. It keeps its room, its automations and its last state, and the period is read again at the next poll. It is removed only if the meter manager clearly reports that it has no peak / off-peak period.
- In the same way, a water heater or home meter whose gateway is missing from the answer at startup is no longer removed at once.
- **A water heater in an ignored room is now ignored too.** It was still published. If you want to keep it, take its room off **Rooms to ignore**.
- **An empty list of homes at startup is tried again**, instead of leaving the plugin idle until a restart.
- **An outage of the energy reads now shows in the log.** `Energy read failed` was documented, but a failed read was only visible with debug logging on. It now gives one warning per outage, with the reason (cloud unreachable, sign-in refused…). No energy is lost: the missed hours are read again, up to 30 days back.
- New "Certified by Homebridge" badge in the README. It replaces the "Verified by Homebridge" one and always shows the result of Homebridge's checks for the newest version.
- README and **Support** tab brought in line with each other and with the plugin: same troubleshooting messages in both, 4-hour average power of the whole-home meter, `homestatus` in the diagram.

## 0.3.2 (2026-12-27)

Documentation only: the plugin works exactly as in 0.3.1.

- README: corrected what Apple Home shows in its Energy section. The power (W) of the whole home, the meter, each room and each water heater is shown; the **Usages** section (consumption charts in kWh) depends on Apple and did not appear in France when checked in December 2026.
- **Support** tab: the same note about the **Usages** charts.

## 0.3.1 (2026-12-24)

Documentation only: the plugin works exactly as in 0.3.0.

- README, **Support** tab and settings descriptions brought in line with 0.3.0: the off-peak sensor's own 5-minute read, the catch-up after a long break, and new or renamed devices picked up once a day.
- Troubleshooting: the log messages added in 0.3.0 are explained (`Missing from the Intuis account`, `Catching up after a long break`, `Reading the rooms and devices again failed`).

## 0.3.0 (2026-12-22)

- **No energy lost after a long break.** The plugin only read the last `lookbackHours` (36 by default), so the consumption of a longer stop of Homebridge, or of a longer cloud outage, was never counted. It now starts again from the last successful read of each device, up to 30 days back. This works for breaks that start after the update to 0.3.0.
- **The "Off-peak hours" sensor follows the switch within about 5 minutes**, instead of `pollInterval` (15 by default). The tariff period is now read on its own, every 5 minutes. An outage gives one warning in the log, not one per read.
- **New and renamed rooms and water heaters are picked up without a restart.** The account is read again once a day. A renamed device stays the same accessory.
- **Rooms and automations in Apple Home are better protected.** An update keeps every accessory, as before. In addition, a device missing from the Intuis answer at startup is no longer removed at once: it is kept, with its counter, and removed only if it is still missing a day later. A room excluded in the settings is still removed at once.
- **Changing the measure resolution no longer counts recent energy twice.** Slots of different lengths overlapped, so up to `lookbackHours` of consumption could be added again.
- Changing `lookbackHours` can no longer count old slots a second time.
- Energy and status reads made at the same time share one sign-in.
- Debug log: the latest slot of each device, and the meter manager's own indexes each time they change, to find out whether they are fresher than the energy measures, which arrive hours late.

## 0.2.2 (2026-12-19)

The plugin is now **verified by Homebridge**. This release follows the review notes.

- **The probe tool is no longer in the npm package.** `intuis-energy-probe` read the Intuis username and password from environment variables, which the Homebridge verification flagged for review. It is a development tool, so it now lives in the repository only (`npm run probe` from a clone, see the README). The installed plugin reads no environment variable.
- **A clear message if Intuis changes its app ID.** The plugin signs in with the client ID and secret of the Intuis Connect app. If Intuis refuses them (`invalid_client`), the log now says so and explains what to do, instead of pointing at the password. The README explains this limitation.
- **The off-peak sensor is no longer removed when the status read fails at startup.** It stays in Apple Home with its last state, so automations keep working, and the next poll reads the period again. It is removed only if the meter manager answers that it has no peak / off-peak period.
- "Verified by Homebridge" badge in the README.

## 0.2.1 (2026-12-16)

Security hardening from a full code review.

- **A refused password is no longer retried on every call.** When the Intuis token expired and the password had changed, one poll sent a new password login per room (about a dozen failed logins every 15 minutes), which could get the Intuis account locked. After a refusal, no password login is sent again for an hour; restarting Homebridge after fixing the password tries again at once.
- Error messages from the Intuis cloud are cleaned of control characters before they reach the log, like every other cloud text.
- The saved energy counters are checked when they are read back from disk: a damaged file can no longer make a counter NaN or negative.
- The token lifetime announced by the cloud is kept between 5 minutes and 24 hours.
- Only the known measure scales are accepted, also in `intuis-energy-probe` (no inherited key such as `constructor`).

## 0.2.0 (2026-12-15)

- **Settings and Support tabs** in the Homebridge UI plugin settings, like UniFi Protect Alarm: **Settings** shows the usual configuration form, **Support** a short user guide in coloured sections (getting started with numbered steps, using it in Apple Home, settings explained, troubleshooting table) and links to the README, changelog, issues and security policy. The logo and the installed version are shown at the top; the logo ships with the plugin, no image is loaded from the internet. Static page only: no server script, no new dependency, no network request.

## 0.1.1 (2026-12-15)

First release published by the CI workflow with npm trusted publishing and provenance.

- Energy slots dated before 1970 in a cloud answer are now ignored instead of being tracked at a negative time (found by the fuzz tests).
- Accessories report the plugin version as their firmware revision, taken from one constant that a test keeps in step with `package.json`.

## 0.1.0 (2026-12-15)

First stable release, tested on a real Intuis account (Homebridge 2.5.1, Node 26, 10 heated rooms, 2 water heaters, meter manager).

- One Matter electrical sensor per heated room and per water heater, with cumulative energy (kWh) and an average power (W), read from the Intuis cloud in read-only mode (`read_muller` token, read calls only).
- Whole-home meter: the Intuis meter manager (`NMT`, *Manager compteur*) is published as a Matter electrical meter named "Home meter", so Apple Home shows the consumption of the whole home. Its power is averaged over the last 4 hours, because the meter manager reports whole kWh. Option `exposeMeter` (default on).
- "Off-peak hours" sensor: a Matter contact sensor, closed during off-peak hours (HC) and open during peak hours (HP), from the meter manager's live status, for Apple Home automations. Option `exposeOffPeak` (default on).
- Resilience: if the Intuis cloud or the network is down when Homebridge starts, startup is retried after 1, 5, 15, then every 30 minutes, instead of leaving the plugin idle. A refused login is retried only once an hour so the account is never locked. Shutdown cancels any pending retry.
- Security: every cloud answer is validated (plain ids only, control and bidi characters removed from names and codes, implausible values above 10 MWh per slot ignored, response size capped, redirects refused). Property-based fuzz tests (fast-check) cover every parser and found two robustness bugs before release.
