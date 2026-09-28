# SMTP operational alerts

`smtp-alert.py` is an optional destination for the aggregate JSON reports from
`monitor.mjs`. It uses Python 3.9 or newer from `/usr/bin/python3`, with only the
standard library. The intended SMTP service is `mail.durbash.com:587`, with
`alert@durbash.com` as the authenticated username and sender. Recipients must be
configured explicitly; the example deliberately has no recipient or password.

Every connection requires EHLO, verified STARTTLS, a second EHLO, and successful
authentication before sending. The hook uses the system CA trust store and
checks the server hostname. There is no option to disable TLS, skip certificate
verification, or fall back to plaintext. Socket operations time out after five
seconds, and the entire command, including stdin and DNS, has a 15-second
deadline, below the monitor's 20-second subprocess limit.

## Prepare and install

These are deployment instructions, to be performed only within an approved
deployment. Creating or reviewing these files does not install the hook, send
mail, enable a timer, or restart any service.

Install the script and a separate configuration outside the source checkout:

```sh
install -m 0700 -o root -g root /opt/durbash-loan/source/deploy/contabo/smtp-alert.py /opt/durbash-loan/smtp-alert.py
install -m 0600 -o root -g root /opt/durbash-loan/source/deploy/contabo/smtp-alert.example.json /opt/durbash-loan/smtp-alert.json
```

Run the second command only for a new configuration; it would replace an
existing configuration. Fill the private JSON using a trusted local editor or
secret provisioning mechanism. Set `password` to the SMTP mailbox credential and
`recipients` to an explicit array of approved addresses. For the approved
operational mailbox destination, use `"recipients": ["alert@durbash.com"]`.
Leave the username and sender as `alert@durbash.com`. Do not put credentials in
shell arguments, environment variables, Git, chat, logs, or the example file.

The file must be a regular, non-symlink file with exactly mode `0600`, owned by
the account running the hook, with one hard link. A config anywhere inside a Git
checkout or worktree is rejected. Its maximum size is 16 KiB. Keep the script and
its containing directory owned by root and not writable by untrusted users.
The monitor also checks ownership and executable permissions before invoking it.
Retain this credential through the selected provider recovery process or an
independent protected copy. The optional application backup bundle does not
automatically include `smtp-alert.json`; re-provision it when restoring alerts.

The only accepted JSON keys are `host`, `port`, `username`, `password`, `sender`,
and `recipients`. Addresses must be single ASCII mailbox addresses, without
display names, commas, whitespace, or header control characters. The recipient
array must contain between one and ten distinct addresses. TLS is mandatory
regardless of the configured host or port; no transport flags are accepted.

## Verify and enable

An explicitly authorized authentication check connects to the SMTP service but
does not submit an email or read stdin:

```sh
/opt/durbash-loan/smtp-alert.py --check
```

It prints one fixed success line only after verified TLS and authentication
succeed. `--config /absolute/path/smtp-alert.json` selects another private file;
the default is `smtp-alert.json` beside the installed script. There are no
credential CLI options, and the hook does not use ambient deployment variables.

To send one explicitly authorized test without performing any production health
check or changing monitor state, run:

```sh
/opt/durbash-loan/smtp-alert.py --send-test
```

The email has the fixed subject `Durbash monitor: TEST` and explicitly states that
no production health check or deployment was performed. It goes only to the
configured recipients. Successful output contains only SMTP acceptance and the
generated Message-ID, which can be used to verify inbox receipt independently.
It does not claim delivery. `--check` and `--send-test` are mutually exclusive;
neither reads stdin. Normal hook delivery produces no success output.

After the destination and a real notification have been accepted, add this
literal assignment to the existing protected `/opt/durbash-loan/.env`:

```dotenv
DURBASH_MONITOR_ALERT_HOOK='/opt/durbash-loan/smtp-alert.py'
```

The monitor invokes the executable with no arguments and writes its report to
stdin. Verify the test arrives at the intended mailbox. No application restart
is needed for the monitor
to read the hook setting on its next invocation. Timer installation and broader
deployment acceptance remain covered by [monitoring](monitoring.md).

## Data boundaries and failures

The hook accepts at most 32 KiB of JSON containing `ok`, `checkedAt`, `metrics`,
and `issues`, plus the optional `backupMode` enum (`application` or
`provider_managed`). It validates the UTC timestamp, known issue codes, severity,
nonnegative finite metric values, and a fixed metric allowlist. Unknown fields,
duplicate JSON keys, repeated issue codes, inconsistent status, and malformed or
oversized input fail before SMTP is contacted. Incoming issue messages are
discarded; outgoing descriptions come from fixed text in the script. Emails
contain aggregate counts, ages, capacity, issue codes, and monitor time. They do
not copy freeform report text, customer records, provider responses, or secrets.

Exit zero means the server accepted the message for all configured recipients
(or that authentication succeeded for `--check`). SMTP acceptance is not proof
of inbox delivery. Any rejection, TLS failure, timeout, invalid input, or partial
recipient refusal exits nonzero with a fixed error line. Raw exception text,
credentials and provider replies are never printed, and SMTP debug logging is
never enabled. The monitor suppresses hook output and retries after failure
because it persists its fingerprint only following a successful hook.

A timeout after the server accepts DATA, or partial recipient acceptance, can
lead to a duplicate alert on retry. Treat these as operational notifications;
never use this hook to send customer messages. Issue-set changes and recovery
drive notifications; unchanged incidents and changing counts alone do not send
new messages. A healthy initial monitor run sends nothing. SMTP on the same VPS
cannot provide a notification when that VPS or its network is entirely down;
independent external availability monitoring is still separate.

## Offline verification

```sh
python3 deploy/contabo/smtp-alert.test.py
```

Python 3.9 or newer and Node.js 24 or newer are required for these tests. The
producer compatibility test invokes the real monitor with only fake dependencies.
All SMTP calls are mocked. Tests cover verified TLS before authentication,
certificate and authentication failures, correct envelope recipients, header
injection, aggregate-only message construction, private config permissions and
links, deadlines, recovery, partial refusal, and redacted failures. They do not
read production credentials, connect to SMTP, or send email.
