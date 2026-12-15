# Changelog

## Unreleased

- Plugin settings in the Homebridge UI now have two tabs: **Settings** (the usual form) and **Support** (a user guide: getting started, what appears in Apple Home, settings explained, troubleshooting, help links). The page is static: no server script, no extra dependency, no network request of its own.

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
