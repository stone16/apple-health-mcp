# macOS native Shortcut regression

From the checkout with npm dependencies already installed:

1. Run `bash shortcut/native_e2e.sh prepare`. This creates an isolated local D1
   workspace in `/tmp`, applies migrations locally, and generates and signs two
   fixtures. Signing uses Apple’s normal Shortcuts signing service. The
   fixtures themselves can only POST to loopback and use a fixed synthetic token.
2. Open the two signed fixtures in Shortcuts and add them. Only import the uniquely
   named fixtures from the printed workspace.
3. In separate terminals run `bash shortcut/native_e2e.sh serve WORKSPACE` and
   `bash shortcut/native_e2e.sh verify WORKSPACE`. If Shortcuts asks to connect,
   confirm the fixture name and the `127.0.0.1` destination. The script compares
   the fixture's diagnostic Text output, exact local D1 contents,
   and replay timestamps. Cleanup targets only the two fixture dates and checks
   that the isolated database is empty.
4. Stop the local Worker and delete only the two named fixtures you imported.
   The workspace contains synthetic results for inspection.

Keep port 18782 free. The populated fixture passes two dates to the steps loop
and one to the distance loop. Empty lists exercise the production zero-row
path. Both fixtures share the production repeat, formatting, append, combine,
token format guard, authorization template and JSON POST. They use synthetic
Health results, a synthetic token and a loopback URL guard. The fixture adds
counts and a response lookup solely to verify the terminal output.
HealthKit, iOS import and setup, and production HTTPS remain device acceptance
checks. `npm test` does not require macOS.
