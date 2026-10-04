#!/usr/bin/python3
"""Deliver aggregate monitor reports over mandatory, verified SMTP STARTTLS."""

import contextlib
import datetime
import json
import math
import os
from pathlib import Path
import re
import signal
import smtplib
import ssl
import stat
import sys
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import format_datetime, make_msgid


MAX_CONFIG_BYTES = 16 * 1024
MAX_REPORT_BYTES = 32 * 1024
MAX_SAFE_INTEGER = 9007199254740991
SOCKET_TIMEOUT_SECONDS = 5
TOTAL_TIMEOUT_SECONDS = 15
DEFAULT_CONFIG = Path(__file__).resolve().with_name("smtp-alert.json")
FAILURE_MESSAGE = (
    "SMTP alert failed; check private configuration, aggregate report, "
    "verified TLS, authentication and delivery.\n"
)
USAGE = (
    "Usage: smtp-alert.py [--config /absolute/path/smtp-alert.json] [--check | --send-test]\n"
    "Default: read aggregate monitor JSON from stdin and deliver an alert.\n"
    "--check: connect, verify STARTTLS and authenticate; never send mail.\n"
    "--send-test: send a clearly labeled test, without performing health checks.\n"
)

QUEUE_METRICS = frozenset(
    "simulatorPending simulatorOldestSeconds simulatorRetrying simulatorFailed "
    "inboxRetrying launchPending launchOldestSeconds launchPartial launchRetrying "
    "followupDue followupOldestSeconds followupPaused followupUnknown "
    "inboxPending inboxOldestSeconds inboxDeadLetter inboxUnknown admissionFailed outgoingPending "
    "outgoingOldestSeconds outgoingUnknown deliveryFailed extractionPending "
    "extractionOldestSeconds extractionFailed publicationPending "
    "publicationOldestSeconds publicationFailed receiptsPending "
    "receiptsOldestSeconds".split()
)
INTEGER_METRICS = QUEUE_METRICS | {"stackFreeBytes", "backupFreeBytes", "consecutiveFailures"}
DECIMAL_METRICS = frozenset({"stackFreePercent", "backupFreePercent", "backupAgeHours", "probeDurationMs"})
BOOLEAN_METRICS = frozenset({"probeReady"})

# Incoming issue.message is deliberately never copied into an email. These are
# the fixed codes emitted by monitor.mjs; unknown fields and codes fail closed.
ISSUE_TEXT = {
    "monitor_configuration": "Monitoring configuration could not be validated.",
    "service_check": "Service health could not be read.",
    "stack_disk": "Stack free disk space is below its threshold.",
    "backup_disk": "Backup free disk space is below its threshold.",
    "stack_disk_check": "Stack disk capacity could not be measured.",
    "backup_disk_check": "Backup disk capacity could not be measured.",
    "backup_missing": "No complete encrypted backup bundle was found.",
    "backup_stale": "The latest complete backup is older than its threshold.",
    "backup_offsite": "The latest backup lacks off-server copy confirmation.",
    "backup_check": "Completed backup metadata could not be inspected.",
    "backup_provider_managed": "Hosting-provider backups are externally managed; schedule, coverage, retention and recovery are unverified by this monitor.",
    "queue_check": "Read-only queue aggregates could not be read.",
    "extraction_backlog": "Document extraction exceeded its age threshold.",
    "unknown_delivery": "Unknown delivery needs operator reconciliation; do not resend.",
    "inboxDeadLetter": "A failed customer message is blocking later messages; review Settings > Messaging.",
    "inboxUnknown": "Uncertain delivery is blocking later customer messages; reconcile before releasing, never automatically resend.",
    "external_uptime": "The independent public API/database readiness probe failed repeatedly; check application availability, DNS and TLS.",
    "alert_hook_unconfigured": "An external alert hook is not configured.",
    "monitor_state_or_hook": "Monitor state persistence or alert delivery failed.",
    "invocation": "The monitor invocation was invalid.",
}
for _service in ("postgres", "api", "messaging-worker", "document-worker", "knowledge-worker", "web"):
    ISSUE_TEXT["service_" + _service] = "Required service is missing, stopped or unhealthy."
for _metric in (
    "simulatorOldestSeconds",
    "inboxOldestSeconds", "launchOldestSeconds", "followupOldestSeconds",
    "outgoingOldestSeconds", "publicationOldestSeconds", "receiptsOldestSeconds",
):
    ISSUE_TEXT[_metric] = "A due queue item exceeded its age threshold."
for _metric in (
    "simulatorRetrying", "simulatorFailed",
    "launchPartial", "launchRetrying", "inboxRetrying", "admissionFailed",
    "deliveryFailed", "extractionFailed", "publicationFailed",
):
    ISSUE_TEXT[_metric] = "Failed work exists within the configured lookback."


class AlertFailure(Exception):
    """An internal failure whose details must never be logged."""


def require(condition):
    if not condition:
        raise AlertFailure()


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result)
        result[key] = value
    return result


def reject_constant(_value):
    raise AlertFailure()


def read_json(data):
    return json.loads(
        data.decode("utf-8"), object_pairs_hook=unique_object,
        parse_constant=reject_constant,
    )


def valid_hostname(value):
    return (
        isinstance(value, str) and len(value) <= 253
        and re.fullmatch(
            r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
            r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+", value
        ) is not None
    )


def valid_address(value):
    if not isinstance(value, str) or len(value) > 254 or value.count("@") != 1:
        return False
    local, domain = value.split("@")
    return (
        len(local) <= 64 and valid_hostname(domain)
        and re.fullmatch(r"[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*", local)
        is not None
    )


def load_config(path):
    path = Path(path)
    require(path.is_absolute())
    # A production credential file must be outside every source checkout,
    # including Git worktrees, where .git is a file rather than a directory.
    parent = path.parent.resolve()
    require(not any((directory / ".git").exists() for directory in (parent, *parent.parents)))
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    with os.fdopen(os.open(path, flags), "rb") as source:
        metadata = os.fstat(source.fileno())
        require(
            stat.S_ISREG(metadata.st_mode)
            and stat.S_IMODE(metadata.st_mode) == 0o600
            and metadata.st_uid == os.geteuid()
            and metadata.st_nlink == 1
            and 0 < metadata.st_size <= MAX_CONFIG_BYTES
        )
        data = source.read(MAX_CONFIG_BYTES + 1)
    require(len(data) <= MAX_CONFIG_BYTES)
    config = read_json(data)
    require(isinstance(config, dict) and set(config) == {
        "host", "port", "username", "password", "sender", "recipients",
    })
    require(valid_hostname(config["host"]))
    require(type(config["port"]) is int and 1 <= config["port"] <= 65535)
    require(valid_address(config["username"]) and valid_address(config["sender"]))
    password = config["password"]
    require(
        isinstance(password, str) and 1 <= len(password) <= 1024
        and all(32 <= ord(character) <= 126 for character in password)
    )
    recipients = config["recipients"]
    require(isinstance(recipients, list) and 1 <= len(recipients) <= 10)
    require(all(valid_address(address) for address in recipients))
    require(len(set(recipients)) == len(recipients))
    return config


def read_report(source):
    data = source.read(MAX_REPORT_BYTES + 1)
    require(len(data) <= MAX_REPORT_BYTES)
    report = read_json(data)
    required_fields = {"ok", "checkedAt", "metrics", "issues"}
    require(isinstance(report, dict) and required_fields <= set(report) <= required_fields | {"backupMode"})
    if "backupMode" in report:
        require(report["backupMode"] in ("application", "provider_managed"))
    require(type(report["ok"]) is bool)
    checked_at = report["checkedAt"]
    require(
        isinstance(checked_at, str)
        and re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", checked_at)
    )
    datetime.datetime.strptime(checked_at, "%Y-%m-%dT%H:%M:%S.%fZ")
    metrics = report["metrics"]
    require(isinstance(metrics, dict) and set(metrics) <= INTEGER_METRICS | DECIMAL_METRICS | BOOLEAN_METRICS)
    for name, value in metrics.items():
        if name in BOOLEAN_METRICS:
            require(type(value) is bool)
            continue
        require(type(value) in (int, float) and math.isfinite(value) and 0 <= value <= MAX_SAFE_INTEGER)
        if name in INTEGER_METRICS:
            require(type(value) is int)
        elif name.endswith("Percent"):
            require(value <= 100)
    issues = report["issues"]
    require(isinstance(issues, list) and len(issues) <= len(ISSUE_TEXT))
    safe_issues = []
    seen = set()
    for issue in issues:
        require(isinstance(issue, dict) and {"code", "level"} <= set(issue) <= {"code", "level", "message"})
        code, level = issue["code"], issue["level"]
        require(isinstance(code, str) and code in ISSUE_TEXT and code not in seen)
        require(level in ("error", "warning"))
        if "message" in issue:
            require(isinstance(issue["message"], str) and len(issue["message"]) <= 1024)
        seen.add(code)
        safe_issues.append({"code": code, "level": level})
    require(report["ok"] == (not any(issue["level"] == "error" for issue in safe_issues)))
    safe_report = {"ok": report["ok"], "checkedAt": checked_at, "metrics": metrics, "issues": safe_issues}
    if "backupMode" in report:
        safe_report["backupMode"] = report["backupMode"]
    return safe_report


def build_message(config, report=None):
    status = "TEST" if report is None else (
        "ERROR" if not report["ok"] else ("WARNING" if report["issues"] else "RECOVERY")
    )
    message = EmailMessage(policy=SMTP)
    message["From"] = config["sender"]
    message["To"] = ", ".join(config["recipients"])
    message["Subject"] = "Durbash monitor: " + status
    message["Date"] = format_datetime(datetime.datetime.now(datetime.timezone.utc))
    message["Message-ID"] = make_msgid(domain=config["sender"].split("@")[1])
    if report is None:
        message.set_content(
            "Durbash operational monitoring: TEST ONLY\n\n"
            "This is an explicitly requested SMTP test notification.\n"
            "No production health check or deployment was performed.\n"
            "This message does not establish production readiness or recovery.\n"
        )
        return message
    lines = ["Durbash operational monitoring", "Status: " + status, "Checked at: " + report["checkedAt"], "", "Issues:"]
    if "backupMode" in report:
        lines.insert(3, "Backup mode: " + report["backupMode"])
    for issue in report["issues"]:
        lines.append("- {level}: {code}: {text}".format(**issue, text=ISSUE_TEXT[issue["code"]]))
    if not report["issues"]:
        lines.append("- No current issues; the monitor reported recovery.")
    lines.extend(["", "Aggregate metrics:"])
    for name, value in sorted(report["metrics"].items()):
        lines.append("- {}: {}".format(name, json.dumps(value, allow_nan=False)))
    if not report["metrics"]:
        lines.append("- Unavailable.")
    message.set_content("\n".join(lines) + "\n")
    return message


def deliver(config, report=None, *, send_test=False):
    context = ssl.create_default_context()
    # These remain mandatory even if the implementation is refactored later.
    require(context.check_hostname and context.verify_mode == ssl.CERT_REQUIRED)
    client = smtplib.SMTP(config["host"], config["port"], timeout=SOCKET_TIMEOUT_SECONDS)
    try:
        require(client.ehlo()[0] == 250)
        require(client.starttls(context=context)[0] == 220)
        require(client.ehlo()[0] == 250)
        client.login(config["username"], config["password"])
        if report is not None or send_test:
            message = build_message(config, report)
            refused = client.send_message(
                message, from_addr=config["sender"],
                to_addrs=config["recipients"],
            )
            require(not refused)
            return str(message["Message-ID"])
    finally:
        # Closing locally avoids turning an already acknowledged DATA delivery
        # into a retry merely because the server fails to acknowledge QUIT.
        client.close()


@contextlib.contextmanager
def deadline():
    def expire(_signum, _frame):
        raise AlertFailure()

    previous_handler = signal.signal(signal.SIGALRM, expire)
    previous_timer = signal.setitimer(signal.ITIMER_REAL, TOTAL_TIMEOUT_SECONDS)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous_handler)
        if previous_timer[0]:
            signal.setitimer(signal.ITIMER_REAL, *previous_timer)


def options(arguments):
    config_path, check, send_test = DEFAULT_CONFIG, False, False
    seen = set()
    position = 0
    while position < len(arguments):
        option = arguments[position]
        require(option not in seen)
        seen.add(option)
        if option == "--check":
            check = True
        elif option == "--send-test":
            send_test = True
        elif option == "--config":
            position += 1
            require(position < len(arguments) and Path(arguments[position]).is_absolute())
            config_path = Path(arguments[position])
        else:
            raise AlertFailure()
        position += 1
    require(not (check and send_test))
    return config_path, check, send_test


def main(arguments=None):
    arguments = sys.argv[1:] if arguments is None else arguments
    if arguments == ["--help"]:
        sys.stdout.write(USAGE)
        return 0
    try:
        with deadline():
            config_path, check, send_test = options(arguments)
            config = load_config(config_path)
            report = None if check or send_test else read_report(sys.stdin.buffer)
            message_id = deliver(config, report, send_test=send_test)
        if check:
            sys.stdout.write("SMTP authentication check succeeded; no message sent.\n")
        elif send_test:
            sys.stdout.write("SMTP test accepted; Message-ID: {}\n".format(message_id))
        return 0
    except Exception:
        # Neither exception text, provider responses nor configuration values
        # are safe to print. The monitor also suppresses hook output.
        sys.stderr.write(FAILURE_MESSAGE)
        return 1


if __name__ == "__main__":
    sys.exit(main())
