# Changelog

## Unreleased

- Security hardening: ids from the Intuis cloud must be short plain ids (else ignored), names and tariff codes are stripped of control and bidi characters before they reach logs or Apple Home, and cloud objects are never converted with `String()` (found by fuzzing: an object with a `toString` field made the home list throw).
- Off-peak hours sensor: a Matter contact sensor, closed during off-peak hours (HC) and open during peak hours (HP), from the meter manager's live status (`homestatus`, read-only). For Apple Home automations. Option `exposeOffPeak` (default on).
- Whole-home meter power: averaged over the last 4 hours. The meter manager reports whole kWh, so a 1-hour average only moved in 1 kW steps (seen on a real account as a fixed "1.00 kW").
- Whole-home meter: the Intuis meter manager (`NMT`, *Manager compteur*) is published as a Matter electrical meter, so Apple Home shows the consumption of the whole home. Option `exposeMeter` (default on). It is named "Home meter" (Intuis gives it no name).
- Property-based fuzz tests (fast-check) for everything that reads cloud data or the config, detected by OpenSSF Scorecard.
- Ignore implausible slot values from the cloud (above 10 MWh), which could otherwise push the energy counter to infinity (found by fuzzing).

## 0.1.0-beta.1 (2026-12-14)

- First version: one Matter electrical sensor per heated room and per water heater, with cumulative energy (kWh) and an average power (W), read from the Intuis cloud in read-only mode.
