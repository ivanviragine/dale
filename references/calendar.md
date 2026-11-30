# Google Calendar planning

Google Calendar is optional, machine-global, and read-only. It supplies agenda and capacity evidence to `today`, `day-plan`, `week-plan`, and `next-task`; it is not a task provider and never creates a Calendar event.

## Connect

For a personal Google Account, create a project and client that you control. DALE never asks for a shared OAuth client secret or sends Calendar data through a service.

1. [Create or select a Google Cloud project](https://console.cloud.google.com/projectselector2/home/dashboard).
2. [Enable the Google Calendar API](https://console.cloud.google.com/apis/library/calendar-json.googleapis.com).
3. In [Google Auth Platform](https://console.cloud.google.com/auth/overview), configure the OAuth audience. While the app is in **Testing**, add the Google account that will connect DALE as a test user.
4. In [Clients](https://console.cloud.google.com/auth/clients), create an OAuth client of type **Desktop app** and download its JSON file.

Then run the guided command and paste the downloaded file path:

```bash
npm run calendar -- connect
```

The guide prints the same links rather than opening a browser automatically, so project setup also works from SSH and other headless terminals. The OAuth callback must reach the machine running `connect`: run the command on the browser's machine, or, for a remote SSH host, forward the callback port shown in the authorization URL (for example, from the browser machine: `ssh -N -L <port>:127.0.0.1:<port> user@host`). For scripting or when the file path is already known, pass it directly:

```bash
npm run calendar -- connect --credentials /path/to/client_secret.json
```

### Testing or In production?

For a project used only by you, either setting is valid:

| OAuth audience status | Trade-off |
| --- | --- |
| **Testing** | Fastest initial setup, but Google expires test-user authorizations after seven days. Add your account as a test user. |
| **In production** | Avoids the seven-day Testing authorization expiry, but the app may still show Google's unverified-app warning and is subject to Google's policy and user-cap rules until verified. |

Publishing an app is **not** the same as completing OAuth verification. For a personal BYOC project, it is normal to continue through the unverified-app warning after confirming the project and scopes are yours. Do not publish a shared DALE client or upload your downloaded client JSON to a repository. See Google's [publishing-status documentation](https://support.google.com/cloud/answer/15549945) and [verification guidance](https://support.google.com/cloud/answer/13464323) for the current policy.

If a Google Workspace administrator blocks the authorization, DALE cannot override that policy; ask the administrator to allow the client or use an account that is permitted to authorize Calendar access.

The command prints a Google authorization URL and waits on a random `127.0.0.1` loopback port for the callback. Agenda mode requests Calendar-list and event-read scopes. For anonymous busy intervals without event titles, use:

```bash
npm run calendar -- connect --credentials /path/to/client_secret.json --availability-only
```

Availability-only FreeBusy data cannot distinguish tentative events from confirmed meetings or ordinary all-day events from other opaque busy time. Capacity is therefore withheld unless `tentativeEventsBlockTime` and `allDayDefaultEventsBlockTime` are both `true`; agenda mode can apply the more selective policies.

Google installed-app OAuth does not support incremental authorization. Changing from availability-only to agenda mode therefore requires running `connect` again and explicitly consenting to the new complete read-only scope set. Calendar write scopes are never requested.

Connection profiles are optional:

```bash
npm run calendar -- connect --credentials /path/to/client_secret.json --profile work
npm run calendar -- status --profile work
npm run calendar -- calendars --profile work
npm run calendar -- disconnect --profile work
```

The connection file lives under `~/.dale/`, has mode 0600, and is separate from `config.json`. `disconnect` removes only the local connection file; revoke the OAuth grant from the Google Account permissions page when remote revocation is also wanted.

## Verify and troubleshoot

Use the check that matches the question you need answered:

- `npm run doctor` is online by default. When machine-global Calendar is enabled, its stable `integration.google-calendar.oauth` finding checks the selected profile's local connection, refreshes the grant, makes a read-only Calendar-list authorization probe, then checks the active mode's Calendar access. It also fails when agenda details are configured with an availability-only connection and directs you to reconnect in agenda mode. It does not rewrite tokens, timestamps, permissions, or the connection-file mode.
- `npm run doctor -- --offline` reads only the local connection's presence and shape. A valid-looking connection is reported as unverified; rerun doctor online to test the grant and authorization.
- `npm run calendar -- status --verify` is the deeper Calendar probe. It may refresh and persist a token, lists accessible calendars, and probes every configured Events or FreeBusy endpoint for the active mode.

`status` without `--verify` checks local configuration and connection-file shape without contacting Google. Add `--verify` for the deeper probe:

```bash
npm run calendar -- status --verify
```

Neither command creates, changes, or deletes an event. Only `calendar status --verify` can update the local mode-0600 connection file with a refreshed access token. Doctor's Calendar outcomes and repairs are explicit:

- **Disabled or unconfigured** — Calendar OAuth is optional, so doctor passes and says no connection is required. Enable `calendar.enabled` in `~/.dale/config.json` and then run `npm run calendar -- connect` when you want Calendar planning.
- **Disconnected** — doctor fails with `NOT_CONNECTED`; download a Desktop OAuth client JSON and run `npm run calendar -- connect`.
- **Invalid local credentials** — doctor fails with `INVALID_CONNECTION` for malformed, incomplete, or empty local fields, or `INVALID_CLIENT` when Google rejects the Desktop client. Check the Desktop client in Google Cloud and reconnect with `npm run calendar -- connect`.
- **Revoked or expired grant** — doctor fails with `RECONNECT_REQUIRED`; run `npm run calendar -- connect` again. This is common after the seven-day Testing-mode authorization expiry.
- **Missing authorization** — doctor fails with `REAUTHORIZE_REQUIRED`; reconnect and approve DALE's requested read-only Calendar scopes.
- **Transport failure** — doctor warns with `TRANSPORT_ERROR`, rather than claiming that credentials are bad. Check DNS, proxy/TLS settings, and sandbox network access, then rerun doctor online.
- **Advanced environment override** — when `DALE_GOOGLE_ACCESS_TOKEN` is set, doctor warns that it cannot certify the persisted refresh-token connection that the override bypasses. It never prints the token; unset the variable and rerun doctor to verify the local connection.

Use `npm run doctor -- --json` or `npm run calendar -- status --verify --json` for machine-readable diagnostics. Doctor includes the configured profile and `integration.google-calendar.oauth` in both human and JSON reports.

When `DALE_GOOGLE_ACCESS_TOKEN` is supplied for an advanced integration, `status --verify` uses that token even though no local connection file exists; successful output identifies the source as an environment token and never prints its value.

## Configure

Calendar and planning keys are read only from `~/.dale/config.json`. The repository's `.dale.json` cannot influence them.

```json
{
  "calendar": {
    "enabled": true,
    "provider": "google",
    "profile": "default",
    "availabilityCalendars": ["primary"],
    "agendaCalendars": ["primary"],
    "agendaDetails": true
  },
  "planning": {
    "timeZone": "America/Sao_Paulo",
    "workingHours": {
      "monday": [["09:00", "18:00"]],
      "tuesday": [["09:00", "18:00"]],
      "wednesday": [["09:00", "18:00"]],
      "thursday": [["09:00", "18:00"]],
      "friday": [["09:00", "17:00"]],
      "saturday": [],
      "sunday": []
    },
    "breaks": [
      {
        "name": "Lunch",
        "days": ["monday", "tuesday", "wednesday", "thursday", "friday"],
        "start": "12:00",
        "end": "13:00"
      }
    ],
    "meetingBuffer": {
      "beforeMinutes": 5,
      "afterMinutes": 10
    },
    "minimumFocusMinutes": 60,
    "planningReserveRatio": 0.2,
    "tentativeEventsBlockTime": true,
    "allDayDefaultEventsBlockTime": false
  }
}
```

- `availabilityCalendars`: calendars whose opaque accepted/tentative events consume capacity.
- `agendaCalendars`: calendars whose event titles may appear in agenda mode.
- `agendaDetails`: when false, event titles are omitted even with an agenda-mode grant.
- `workingHours`: zero or more non-overnight local intervals for each weekday.
- `breaks`: named recurring intervals removed from configured working time.
- `meetingBuffer`: 0–120 minutes added before and after ordinary meetings; anonymous busy intervals receive the same conservative buffers in availability-only mode.
- `minimumFocusMinutes`: 15–480 minutes; shorter free intervals are not counted as focus capacity.
- `planningReserveRatio`: 0–0.8 of focus capacity retained for uncertainty and interruptions.
- `tentativeEventsBlockTime`: false makes tentative events non-blocking.
- `allDayDefaultEventsBlockTime`: ordinary all-day events are informational by default; out-of-office remains blocking and birthdays/working location remain non-blocking.

Use `npm run calendar -- calendars` to get exact calendar IDs. Calendar identifiers and account profiles belong only in the global config.

## Capacity semantics

For each local day, the engine unions configured working intervals, subtracts recurring breaks, merges overlapping busy events from selected calendars, applies meeting buffers, and returns every free interval. Focus capacity includes only free intervals at least `minimumFocusMinutes` long. Plannable capacity applies the reserve ratio to focus capacity; it is advisory rather than a promise that every minute can be assigned.

Working hours and breaks use local wall time. If an endpoint falls in a nonexistent spring-forward DST gap, it moves forward by the size of that gap rather than moving backward and inflating capacity.

Cancelled, declined, and transparent events do not block time. Tentative behavior is configurable. Working-location and birthday events are contextual. Existing Focus Time and out-of-office events block capacity. Event titles are bounded untrusted display data; descriptions, attendee lists, and raw event bodies do not enter the activity ledger.

## Commands

```bash
npm run today
npm run today -- --no-calendar
npm run day-plan
npm run day-plan -- --date 2026-08-14 --json
npm run week-plan
npm run week-plan -- --start 2026-08-14 --days 7 --json
npm run calendar-context -- --days 7
```

Partial authentication, per-calendar, configuration, or transport failures remain visible and produce a non-zero exit code while retaining any safe evidence that was collected.

## Test and integration overrides

- `DALE_GOOGLE_CONNECTION`: alternate connection-file path.
- `DALE_GOOGLE_ACCESS_TOKEN`: ephemeral access token; never printed or persisted.
- `DALE_GOOGLE_ACCESS_SCOPES`: space-separated scopes accompanying the ephemeral token.
- `DALE_GOOGLE_ACCESS_MODE`: `agenda` or `availability` for the ephemeral token.
- `DALE_GOOGLE_API_BASE`: alternate Calendar API base; non-HTTPS values are accepted only for loopback test servers.
- `DALE_STATE_DIR`: alternate machine-state directory.
