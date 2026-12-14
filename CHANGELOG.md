# Changelog

## Unreleased

- Property-based fuzz tests (fast-check) for everything that reads cloud data or the config, detected by OpenSSF Scorecard.
- Ignore implausible slot values from the cloud (above 10 MWh), which could otherwise push the energy counter to infinity (found by fuzzing).

## 0.1.0-beta.1 (2026-12-14)

- First version: one Matter electrical sensor per heated room and per water heater, with cumulative energy (kWh) and an average power (W), read from the Intuis cloud in read-only mode.
