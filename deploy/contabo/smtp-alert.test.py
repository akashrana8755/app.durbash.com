#!/usr/bin/env python3
"""Offline SMTP hook tests: all SMTP connections are mocked."""

import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import signal
import smtplib
import ssl
import subprocess
import tempfile
import unittest
from unittest import mock


spec = importlib.util.spec_from_file_location(
    "smtp_alert", Path(__file__).with_name("smtp-alert.py")
)
alert = importlib.util.module_from_spec(spec)
spec.loader.exec_module(alert)

CONFIG = {
    "host": "mail.durbash.com",
    "port": 587,
    "username": "alert@durbash.com",
    "password": "fake-password-only-for-offline-tests",
    "sender": "alert@durbash.com",
    "recipients": ["operator@example.com", "second@example.com"],
}
REPORT = {
    "ok": False,
    "checkedAt": "2026-09-27T12:00:00.000Z",
    "metrics": {"inboxPending": 3, "backupAgeHours": 48.25, "stackFreePercent": 9.1},
    "issues": [{"code": "backup_stale", "level": "error", "message": "Incoming text is not trusted."}],
}


class FakeSMTP:
    def __init__(self):
        self.calls = []
        self.context = None
        self.message = None
        self.envelope = None
        self.tls_error = None
        self.auth_error = None
        self.delivery_error = None
        self.refused = {}
        self.ehlo_responses = [250, 250]

    def ehlo(self):
        self.calls.append("ehlo")
        return self.ehlo_responses.pop(0), b"mock server"

    def starttls(self, *, context):
        self.calls.append("starttls")
        self.context = context
        if self.tls_error:
            raise self.tls_error
        return 220, b"ready"

    def login(self, username, password):
        self.calls.append("login")
        self.auth = (username, password)
        if self.auth_error:
            raise self.auth_error
        return 235, b"authenticated"

    def send_message(self, message, *, from_addr, to_addrs):
        self.calls.append("send_message")
        self.message = message
        self.envelope = (from_addr, to_addrs)
        if self.delivery_error:
            raise self.delivery_error
        return self.refused

    def close(self):
        self.calls.append("close")


class SMTPAlertTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="durbash-smtp-test-")
        self.addCleanup(self.directory.cleanup)
        self.config_path = Path(self.directory.name) / "smtp-alert.json"
        self.write_config(CONFIG)
        self.smtp = FakeSMTP()
        self.connect = self.enterContext(mock.patch.object(alert.smtplib, "SMTP", return_value=self.smtp))

    # unittest.TestCase.enterContext was added after Python 3.9.
    def enterContext(self, manager):
        value = manager.__enter__()
        self.addCleanup(manager.__exit__, None, None, None)
        return value

    def write_config(self, value, mode=0o600):
        self.config_path.write_text(json.dumps(value), encoding="utf-8")
        self.config_path.chmod(mode)

    def invoke(self, *, report=REPORT, check=False, arguments=None, raw=None):
        payload = json.dumps(report).encode() if raw is None else raw
        stdin = io.TextIOWrapper(io.BytesIO(payload), encoding="utf-8")
        stdout, stderr = io.StringIO(), io.StringIO()
        if arguments is None:
            arguments = ["--config", str(self.config_path)] + (["--check"] if check else [])
        with mock.patch.object(alert.sys, "stdin", stdin), contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            result = alert.main(arguments)
        return result, stdout.getvalue(), stderr.getvalue()

    def assert_rejected(self, **kwargs):
        result, stdout, stderr = self.invoke(**kwargs)
        self.assertEqual(result, 1)
        self.assertEqual(stdout, "")
        self.assertEqual(stderr, alert.FAILURE_MESSAGE)
        self.connect.assert_not_called()

    def test_tls_and_second_ehlo_precede_auth_and_delivery(self):
        result, stdout, stderr = self.invoke()
        self.assertEqual((result, stdout, stderr), (0, "", ""))
        self.assertEqual(self.smtp.calls, ["ehlo", "starttls", "ehlo", "login", "send_message", "close"])
        self.connect.assert_called_once_with("mail.durbash.com", 587, timeout=5)
        self.assertEqual(self.smtp.auth, (CONFIG["username"], CONFIG["password"]))
        self.assertTrue(self.smtp.context.check_hostname)
        self.assertEqual(self.smtp.context.verify_mode, ssl.CERT_REQUIRED)
        self.assertEqual(self.smtp.envelope, (CONFIG["sender"], CONFIG["recipients"]))
        self.assertEqual(str(self.smtp.message["From"]), CONFIG["sender"])
        self.assertEqual(str(self.smtp.message["To"]), ", ".join(CONFIG["recipients"]))

    def test_check_authenticates_without_reading_report_or_sending_mail(self):
        result, stdout, stderr = self.invoke(check=True, raw=b"not a report")
        self.assertEqual(result, 0)
        self.assertEqual(stderr, "")
        self.assertEqual(stdout, "SMTP authentication check succeeded; no message sent.\n")
        self.assertEqual(self.smtp.calls, ["ehlo", "starttls", "ehlo", "login", "close"])
        self.assertIsNone(self.smtp.message)

    def test_send_test_uses_explicit_test_content_and_reports_only_acceptance(self):
        result, stdout, stderr = self.invoke(
            arguments=["--config", str(self.config_path), "--send-test"], raw=b"not a report"
        )
        self.assertEqual((result, stderr), (0, ""))
        self.assertEqual(str(self.smtp.message["Subject"]), "Durbash monitor: TEST")
        self.assertIn("No production health check or deployment was performed.", self.smtp.message.get_content())
        self.assertEqual(self.smtp.envelope, (CONFIG["sender"], CONFIG["recipients"]))
        self.assertEqual(stdout, "SMTP test accepted; Message-ID: {}\n".format(self.smtp.message["Message-ID"]))
        self.assertNotIn(CONFIG["password"], stdout)
        for address in CONFIG["recipients"]:
            self.assertNotIn(address, stdout)

    def test_certificate_or_starttls_failure_never_authenticates_or_sends(self):
        for error in (
            ssl.SSLCertVerificationError("secret TLS peer response"),
            smtplib.SMTPNotSupportedError("secret server banner"),
        ):
            with self.subTest(error=type(error)):
                self.smtp.calls = []
                self.smtp.ehlo_responses = [250]
                self.smtp.tls_error = error
                result, stdout, stderr = self.invoke()
                self.assertEqual((result, stdout, stderr), (1, "", alert.FAILURE_MESSAGE))
                self.assertEqual(self.smtp.calls, ["ehlo", "starttls", "close"])

    def test_insecure_tls_context_is_rejected_before_connect(self):
        for context in (
            mock.Mock(check_hostname=False, verify_mode=ssl.CERT_REQUIRED),
            mock.Mock(check_hostname=True, verify_mode=ssl.CERT_NONE),
        ):
            with self.subTest(context=context), mock.patch.object(alert.ssl, "create_default_context", return_value=context):
                self.assert_rejected()

    def test_failed_ehlo_before_or_after_tls_never_authenticates(self):
        for responses in ([500], [250, 500]):
            with self.subTest(responses=responses):
                self.smtp.calls = []
                self.smtp.ehlo_responses = list(responses)
                self.assertEqual(self.invoke()[0], 1)
                self.assertNotIn("login", self.smtp.calls)
                self.assertNotIn("send_message", self.smtp.calls)

    def test_auth_failure_is_redacted_and_never_sends(self):
        self.smtp.auth_error = smtplib.SMTPAuthenticationError(535, CONFIG["password"].encode())
        self.assertEqual(self.invoke(), (1, "", alert.FAILURE_MESSAGE))
        self.assertNotIn("send_message", self.smtp.calls)
        self.assertEqual(self.smtp.calls[-1], "close")

    def test_delivery_failure_and_partial_recipient_refusal_fail_closed(self):
        self.smtp.delivery_error = smtplib.SMTPDataError(550, b"private server response")
        self.assertEqual(self.invoke(), (1, "", alert.FAILURE_MESSAGE))
        self.smtp.delivery_error = None
        self.smtp.ehlo_responses = [250, 250]
        self.smtp.refused = {"second@example.com": (550, b"private recipient status")}
        self.assertEqual(self.invoke(), (1, "", alert.FAILURE_MESSAGE))

    def test_network_timeout_is_redacted(self):
        self.connect.side_effect = TimeoutError("secret endpoint detail")
        self.assertEqual(self.invoke(), (1, "", alert.FAILURE_MESSAGE))

    def test_only_fixed_issue_text_and_aggregate_metrics_enter_email(self):
        report = copy.deepcopy(REPORT)
        report["issues"][0]["message"] = "private customer text\r\nBcc: attacker@example.com\n" + CONFIG["password"]
        self.assertEqual(self.invoke(report=report)[0], 0)
        body = self.smtp.message.get_content()
        wire = self.smtp.message.as_string()
        self.assertIn("inboxPending: 3", body)
        self.assertIn("backupAgeHours: 48.25", body)
        self.assertIn(alert.ISSUE_TEXT["backup_stale"], body)
        for private in ("private customer text", "attacker@example.com", CONFIG["password"], "Incoming text"):
            self.assertNotIn(private, wire)
        self.assertIsNone(self.smtp.message["Bcc"])

    def test_warning_and_recovery_subjects(self):
        for issues, subject in (
            ([{"code": "backup_offsite", "level": "warning"}], "WARNING"),
            ([], "RECOVERY"),
        ):
            with self.subTest(subject=subject):
                self.smtp.ehlo_responses = [250, 250]
                report = {**REPORT, "ok": True, "issues": issues}
                self.assertEqual(self.invoke(report=report)[0], 0)
                self.assertEqual(str(self.smtp.message["Subject"]), "Durbash monitor: " + subject)

    def test_invalid_report_content_is_rejected_before_connect(self):
        examples = []
        for field, value in (
            ("checkedAt", "2026-09-27T12:00:00.000Z\r\nBcc: attacker@example.com"),
            ("checkedAt", "2026-02-30T12:00:00.000Z"),
            ("ok", True),
            ("ok", 0),
            ("backupMode", "unverified private text"),
            ("metrics", {"customerEmail": "private@example.com"}),
            ("metrics", {"inboxPending": True}),
            ("metrics", {"probeReady": 1}),
            ("metrics", {"probeReady": "private customer text"}),
            ("metrics", {"consecutiveFailures": 1.1}),
            ("metrics", {"consecutiveFailures": True}),
            ("metrics", {"probeDurationMs": -1}),
            ("metrics", {"inboxPending": 1.1}),
            ("metrics", {"inboxPending": -1}),
            ("metrics", {"inboxPending": alert.MAX_SAFE_INTEGER + 1}),
            ("metrics", {"stackFreePercent": 101}),
            ("metrics", {"backupAgeHours": float("inf")}),
            ("issues", [{"code": "private customer text", "level": "error"}]),
            ("issues", [{"code": "backup_stale", "level": "error", "customer": "private"}]),
            ("issues", [{"code": "backup_stale", "level": "private text"}]),
            ("issues", REPORT["issues"] * 2),
        ):
            examples.append({**REPORT, field: value})
        examples.append({**REPORT, "customer": "private customer text"})
        for report in examples:
            with self.subTest(report=report):
                self.assert_rejected(report=report)

    def test_oversized_malformed_duplicate_or_non_utf8_report_is_rejected(self):
        for raw in (
            b" " * (alert.MAX_REPORT_BYTES + 1), b"not JSON", b"\xff",
            json.dumps(REPORT).replace('"ok": false', '"ok": false, "ok": false').encode(),
            b"[" * 2000,
        ):
            with self.subTest(length=len(raw)):
                self.assert_rejected(raw=raw)

    def test_config_permission_owner_type_and_link_checks(self):
        for mode in (0o644, 0o640, 0o400, 0o660, 0o1600):
            with self.subTest(mode=mode):
                self.config_path.chmod(mode)
                self.assert_rejected(check=True)
        self.config_path.chmod(0o600)
        with mock.patch.object(alert.os, "geteuid", return_value=os.geteuid() + 1):
            self.assert_rejected(check=True)
        original = self.config_path.with_name("original.json")
        self.config_path.rename(original)
        self.config_path.symlink_to(original)
        self.assert_rejected(check=True)
        self.config_path.unlink()
        os.link(original, self.config_path)
        self.assert_rejected(check=True)
        self.config_path.unlink()
        self.config_path.mkdir()
        self.assert_rejected(check=True)
        self.config_path.rmdir()
        os.mkfifo(self.config_path, 0o600)
        self.assert_rejected(check=True)

    def test_config_inside_git_checkout_is_rejected(self):
        for is_file in (True, False):
            git = self.config_path.parent / ".git"
            if is_file:
                git.write_text("gitdir: elsewhere\n")
            else:
                git.mkdir()
            self.assert_rejected(check=True)
            git.unlink() if is_file else git.rmdir()

    def test_header_injection_invalid_addresses_and_insecure_options_are_rejected(self):
        for field, value in (
            ("sender", "alert@durbash.com\r\nBcc: attacker@example.com"),
            ("username", "alert@durbash.com\nAUTH other"),
            ("host", "mail.durbash.com\r\nAUTH other"),
            ("password", "fake\npassword"),
            ("password", ""),
            ("port", True),
            ("port", 0),
            ("recipients", []),
            ("recipients", ["operator@example.com\r\nBcc: attacker@example.com"]),
            ("recipients", ["operator@example.com,attacker@example.com"]),
            ("recipients", ["Operator <operator@example.com>"]),
            ("recipients", ["operator@example.com", "operator@example.com"]),
            ("recipients", ["operator@-example.com"]),
            ("recipients", ["first..second@example.com"]),
            ("recipients", ["operator@localhost"]),
            ("verifyTLS", False),
            ("starttls", False),
        ):
            with self.subTest(field=field, value=value):
                self.write_config({**CONFIG, field: value})
                self.assert_rejected(check=True)

    def test_oversized_and_duplicate_config_is_rejected(self):
        for raw in (
            " " * (alert.MAX_CONFIG_BYTES + 1),
            json.dumps(CONFIG).replace('"port": 587', '"port": 587, "port": 25'),
            "not JSON", "",
        ):
            self.config_path.write_text(raw)
            self.assert_rejected(check=True)

    def test_default_config_is_sibling_and_no_arguments_read_stdin(self):
        self.assertEqual(alert.DEFAULT_CONFIG, Path(alert.__file__).resolve().with_name("smtp-alert.json"))
        with mock.patch.object(alert, "DEFAULT_CONFIG", self.config_path):
            self.assertEqual(self.invoke(arguments=[]), (0, "", ""))
        self.assertIn("send_message", self.smtp.calls)

    def test_actual_monitor_reports_remain_compatible_in_both_backup_modes(self):
        # Invoke the real producer with entirely fake dependencies: no Docker,
        # environment files, databases, backups, hook execution or network.
        javascript = r"""
          import { runMonitor } from './monitor.mjs';
          const reports = ['application', 'provider_managed'].map(mode => runMonitor(
            { envFile: '/unused', stackDir: '/unused' },
            {
              now: Date.parse('2026-09-27T12:00:00.000Z'),
              readEnvironment: () => ({
                DURBASH_BACKUP_MODE: mode,
                DURBASH_WORKSPACE_ID: '11111111-1111-4111-8111-111111111111',
                POSTGRES_DB: 'durbash',
              }),
              run: () => JSON.stringify(['postgres', 'api', 'knowledge-worker', 'web']
                .map(Service => ({Service, State: 'running', Health: 'healthy'}))),
              statfs: () => ({bavail: 1000000, bsize: 4096, blocks: 2000000}),
              completedBackup: () => ({ageHours: 1, offsiteConfigured: true, offsiteConfirmed: true}),
              databaseJson: () => new Proxy({}, {get: (_target, key) => ({
                simulatorPending: 2, simulatorOldestSeconds: 301,
                simulatorRetrying: 1, simulatorFailed: 1,
                inboxDeadLetter: 2, inboxUnknown: 1,
              }[key] ?? 0)}),
            }
          ).report);
          process.stdout.write(JSON.stringify(reports));
        """
        result = subprocess.run(
            ["node", "--input-type=module", "-e", javascript],
            cwd=Path(__file__).parent, capture_output=True, check=True, timeout=10,
        )
        reports = json.loads(result.stdout)
        self.assertEqual([report["backupMode"] for report in reports], ["application", "provider_managed"])
        for report in reports:
            with self.subTest(mode=report["backupMode"]):
                self.smtp.ehlo_responses = [250, 250]
                self.assertEqual(self.invoke(report=report)[0], 0)
                self.assertIn("Backup mode: " + report["backupMode"], self.smtp.message.get_content())
                self.assertIn("simulatorOldestSeconds", self.smtp.message.get_content())
                self.assertIn("simulatorRetrying", self.smtp.message.get_content())
                self.assertIn("simulatorFailed", self.smtp.message.get_content())
                self.assertIn("inboxDeadLetter: 2", self.smtp.message.get_content())
                self.assertIn("inboxUnknown: 1", self.smtp.message.get_content())
                self.assertIn(alert.ISSUE_TEXT["service_messaging-worker"], self.smtp.message.get_content())
                self.assertIn(alert.ISSUE_TEXT["service_document-worker"], self.smtp.message.get_content())
                self.assertIn("never automatically resend", self.smtp.message.get_content())
                self.assertTrue({"service_messaging-worker", "service_document-worker", "inboxDeadLetter", "inboxUnknown"} <= {
                    entry["code"] for entry in report["issues"]
                })
        self.assertIn("backup_provider_managed", self.smtp.message.get_content())

    def test_actual_independent_probe_down_and_recovery_reports_are_compatible(self):
        # Exercise the actual report producer; fetch is fake and the SMTP client
        # remains mocked. No host configuration, hook, timer or network is used.
        javascript = r"""
          const {checkPublicReadiness, uptimeTransition} = await import('../observability/external-uptime.mjs');
          const now = Date.parse('2026-10-04T12:00:00.000Z');
          const fail = await checkPublicReadiness('https://example.com/health/public', {
            now: () => now,
            fetch: async () => new Response('{"status":"not_ready"}', {
              status: 503, headers: {'content-type': 'application/json'},
            }),
          });
          let next;
          for (let attempt = 0; attempt < 3; attempt++) next = uptimeTransition(next?.state, fail, now);
          const down = next.report;
          const ready = await checkPublicReadiness('https://example.com/health/public', {
            now: () => now + 1000,
            fetch: async () => new Response('{"status":"ready"}', {
              headers: {'content-type': 'application/json'},
            }),
          });
          const recovered = uptimeTransition(next.state, ready, now + 1000).report;
          process.stdout.write(JSON.stringify([down, recovered]));
        """
        result = subprocess.run(
            ["node", "--input-type=module", "-e", javascript],
            cwd=Path(__file__).parent, capture_output=True, check=True, timeout=10,
        )
        down, recovered = json.loads(result.stdout)
        self.assertEqual(down["metrics"]["consecutiveFailures"], 3)
        self.assertFalse(down["metrics"]["probeReady"])
        self.assertTrue(recovered["metrics"]["probeReady"])
        down["issues"][0]["message"] = "private customer text and secret endpoint"
        for report, subject in ((down, "ERROR"), (recovered, "RECOVERY")):
            with self.subTest(subject=subject):
                self.smtp.ehlo_responses = [250, 250]
                self.assertEqual(self.invoke(report=report), (0, "", ""))
                self.assertEqual(str(self.smtp.message["Subject"]), "Durbash monitor: " + subject)
                body = self.smtp.message.get_content()
                self.assertIn("probeReady: " + json.dumps(report["metrics"]["probeReady"]), body)
                self.assertIn("probeDurationMs: 0", body)
                self.assertNotIn("private customer text", body)
                self.assertNotIn("secret endpoint", body)
                if not report["ok"]:
                    self.assertIn(alert.ISSUE_TEXT["external_uptime"], body)

    def test_invalid_cli_never_echoes_arguments(self):
        for arguments in (
            ["--password", CONFIG["password"]], ["--config"],
            ["--config", "relative.json"], ["--check", "--check"],
            ["--check", "--send-test"],
        ):
            with self.subTest(arguments=arguments):
                self.assert_rejected(arguments=arguments)

    def test_total_deadline_covers_stdin_and_is_restored(self):
        original_handler = signal.getsignal(signal.SIGALRM)

        def expire_while_reading(_source):
            signal.getsignal(signal.SIGALRM)(signal.SIGALRM, None)

        with mock.patch.object(alert, "read_report", side_effect=expire_while_reading):
            self.assert_rejected()
        self.assertEqual(signal.getsignal(signal.SIGALRM), original_handler)
        self.assertEqual(signal.getitimer(signal.ITIMER_REAL), (0.0, 0.0))
        with mock.patch.object(alert.signal, "setitimer", return_value=(0.0, 0.0)) as timer:
            with alert.deadline():
                pass
        self.assertEqual(timer.call_args_list[0].args, (signal.ITIMER_REAL, 15))


if __name__ == "__main__":
    unittest.main()
