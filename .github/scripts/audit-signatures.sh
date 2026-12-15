#!/usr/bin/env bash
# Verifies the registry signatures and the provenance attestations of every installed package.
#
# npm 10 (bundled with Node 20 and 22) can report a false "invalid attestation" on a random
# package: it checks packages in parallel, its bundled Sigstore trust root is out of date, so on
# a cold cache every check downloads trusted_root.json again, and one check can read the file
# while another is still writing it (sigstore/sigstore-js#1752, #1753).
#
# The check is therefore run a second time, once the cache is warm, ONLY when every failure is an
# attestation verification error (EATTESTATIONVERIFY). A tampered package fails both runs, since
# its attestation does not match; a missing or invalid registry signature fails at once.
set -euo pipefail

report=$(mktemp)
trap 'rm -f "$report"' EXIT

run() {
  local status=0
  npm audit signatures --json >"$report" || status=$?
  # Prints a summary and decides: 0 = verified, 2 = only attestation errors, 1 = anything else.
  STATUS=$status node -e '
    const fs = require("node:fs");
    let report;
    try {
      report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    } catch {
      console.log("::error::npm audit signatures gave no readable report");
      process.exit(1);
    }
    const invalid = Array.isArray(report.invalid) ? report.invalid : null;
    const missing = Array.isArray(report.missing) ? report.missing : null;
    if (!invalid || !missing) {
      console.log("::error::npm audit signatures gave an unexpected report");
      process.exit(1);
    }
    for (const p of missing) console.log(`missing registry signature: ${p.name}@${p.version}`);
    for (const p of invalid) console.log(`invalid (${p.code}): ${p.name}@${p.version}`);
    if (invalid.length === 0 && missing.length === 0) {
      if (process.env.STATUS !== "0") {
        console.log(`::error::npm audit signatures exited with ${process.env.STATUS} and a clean report`);
        process.exit(1);
      }
      console.log("All registry signatures and attestations verified.");
      process.exit(0);
    }
    process.exit(missing.length === 0 && invalid.every((p) => p.code === "EATTESTATIONVERIFY") ? 2 : 1);
  ' "$report"
}

status=0
run || status=$?
if [ "$status" -eq 2 ]; then
  echo "::warning::Attestation check failed, running it again on a warm Sigstore cache (sigstore/sigstore-js#1752)"
  # The second run decides alone: verified means success, anything else is a failure.
  run && exit 0
  exit 1
fi
exit "$status"
