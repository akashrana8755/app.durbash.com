#!/usr/bin/env python3
"""Process-level backup/recovery tests with mocked Docker/age; no real database or secrets."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent
WORKSPACE = "00000000-0000-7000-8000-000000000001"
ATTACHMENT = "00000000-0000-7000-8000-000000000002"
SECRET = "test-only-secret-must-never-appear-in-output"


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name).resolve()
        self.deploy = self.root / "deploy"
        self.deploy.mkdir(mode=0o700)
        for name in ("backup.sh", "backup.py", "backup-file-references.sql"):
            shutil.copy(ROOT / name, self.deploy / name)
        self.files = self.deploy / "private-files"
        self.files.mkdir(mode=0o700)
        workspace = self.files / WORKSPACE
        workspace.mkdir(mode=0o700)
        self.content = b"synthetic private customer document\n"
        self.key = ATTACHMENT + "-" + hashlib.sha256(self.content).hexdigest() + ".bin"
        self.file = workspace / self.key
        self.file.write_bytes(self.content)
        self.file.chmod(0o600)
        (workspace / (ATTACHMENT + "-" + WORKSPACE + ".tmp")).write_bytes(b"unfinished")
        self.backups = self.root / "backups"
        self.backups.mkdir(mode=0o700)
        self.bin = self.root / "bin"
        self.bin.mkdir()
        self.events = self.root / "events"
        self.references = self.root / "references.jsonl"
        self.references.write_text(json.dumps({"workspaceId": WORKSPACE, "storageKey": self.key, "sha256": hashlib.sha256(self.content).hexdigest(), "byteSize": len(self.content)}) + "\n")
        self.references.chmod(0o600)
        self.executable("docker", '''import os,sys
from pathlib import Path
args=sys.argv[1:]
with Path(os.environ["TEST_EVENTS"]).open("a") as out: out.write("inventory\\n" if "psql" in args else "dump\\n" if "pg_dump" in args else "verify\\n")
if "psql" in args:
 query=sys.stdin.read()
 assert query.startswith("BEGIN READ ONLY;") and "ON_ERROR_STOP=1" in args
 if os.environ.get("TEST_FAIL_INVENTORY"): print(os.environ["TEST_SECRET"],file=sys.stderr);sys.exit(1)
 sys.stdout.write(Path(os.environ["TEST_REFERENCES"]).read_text());sys.exit(0)
if os.environ.get("TEST_FAIL_DUMP") and "pg_dump" in args: print(os.environ["TEST_SECRET"],file=sys.stderr);sys.exit(1)
if "pg_dump" in args: sys.stdout.buffer.write(b"PGDMP-synthetic-database")
else:
 data=sys.stdin.buffer.read()
 if data != b"PGDMP-synthetic-database" or os.environ.get("TEST_FAIL_VERIFY"): sys.exit(1)
''')
        # MOCK ONLY: base64 makes the transport opaque for assertions but is not encryption.
        self.executable("age", '''import base64,os,sys
from pathlib import Path
if os.environ.get("TEST_FAIL_AGE"): print(os.environ["TEST_SECRET"],file=sys.stderr);sys.exit(1)
if "--encrypt" in sys.argv:
 sys.stdout.buffer.write(b"MOCK-AGE\\n"+base64.b64encode(sys.stdin.buffer.read()))
else:
 value=Path(sys.argv[-1]).read_bytes()
 if not value.startswith(b"MOCK-AGE\\n"): sys.exit(1)
 sys.stdout.buffer.write(base64.b64decode(value.split(b"\\n",1)[1]))
''')
        self.settings = {
            "POSTGRES_DB": "durbash_loan", "POSTGRES_USER": "postgres",
            "DURBASH_BACKUP_DIR": str(self.backups),
            "DURBASH_BACKUP_AGE_RECIPIENT": "age1" + "a" * 58,
            "TEST_EVENTS": str(self.events), "TEST_REFERENCES": str(self.references), "TEST_SECRET": SECRET,
        }
        self.env_file = self.deploy / ".env"
        self.identity = self.root / "recovery-key"
        self.identity.write_text("TEST IDENTITY")
        self.identity.chmod(0o600)
        self.environment = {**os.environ, "PATH": str(self.bin) + os.pathsep + os.environ["PATH"]}

    def tearDown(self):
        self.temporary.cleanup()

    def executable(self, name, body):
        path = self.bin / name
        path.write_text("#!" + sys.executable + "\n" + body)
        path.chmod(0o700)
        return path

    def save_settings(self):
        # Fixture values contain no quotes; production env remains trusted shell syntax.
        self.env_file.write_text("".join(key + "='" + value + "'\n" for key, value in self.settings.items()))
        self.env_file.chmod(0o600)

    def run_backup(self):
        self.save_settings()
        result = subprocess.run(["bash", str(self.deploy / "backup.sh")], env=self.environment, text=True, capture_output=True)
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        return result

    def bundles(self):
        return list(self.backups.glob("durbash_loan_v2_*"))

    def old_backups(self):
        old = self.backups / ("durbash_loan_v2_20000101T000000Z_" + "a" * 32)
        old.mkdir(mode=0o700)
        (old / "COMPLETED.json").write_text(json.dumps({"formatVersion": 2, "database": "durbash_loan", "completedAt": "2000-01-01T00:00:00+00:00"}))
        legacy = self.backups / "durbash_loan_20000101T000000Z_1.dump"
        legacy.write_bytes(b"legacy")
        return old, legacy

    def restore(self, bundle, destination):
        return subprocess.run([sys.executable, str(self.deploy / "backup.py"), "restore", str(bundle), str(self.identity), str(destination)], env=self.environment, text=True, capture_output=True)

    def test_complete_roundtrip_covers_database_files_and_separate_config(self):
        result = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("PENDING", result.stdout)
        bundle, = self.bundles()
        self.assertEqual(set(p.name for p in bundle.iterdir()), {"backup.tar.age", "config.env.age", "SHA256SUMS", "COMPLETED.json"})
        self.assertEqual(self.events.read_text().splitlines(), ["inventory", "dump", "verify"])
        for file in bundle.iterdir():
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(SECRET.encode(), file.read_bytes())
        destination = self.root / "restored"
        restored = self.restore(bundle, destination)
        self.assertEqual(restored.returncode, 0, restored.stderr)
        self.assertEqual((destination / "database.dump").read_bytes(), b"PGDMP-synthetic-database")
        self.assertEqual((destination / "private-files" / WORKSPACE / self.key).read_bytes(), self.content)
        self.assertEqual((destination / "config.env").read_bytes(), self.env_file.read_bytes())
        self.assertEqual((destination / "config.env").stat().st_mode & 0o777, 0o600)
        self.assertFalse(list(destination.rglob("*.tmp")))
        self.assertEqual(self.restore(bundle, destination).returncode, 1)

    def test_failure_does_not_complete_or_prune_or_log_secrets(self):
        for failure in ("TEST_FAIL_INVENTORY", "TEST_FAIL_DUMP", "TEST_FAIL_VERIFY", "TEST_FAIL_AGE"):
            with self.subTest(failure=failure):
                old, legacy = self.old_backups()
                self.settings[failure] = "true"
                self.assertEqual(self.run_backup().returncode, 1)
                self.assertEqual(self.bundles(), [old])
                self.assertTrue(legacy.exists())
                self.assertFalse(list(self.backups.glob(".incomplete-*")))
                del self.settings[failure]
                shutil.rmtree(old)

    def test_missing_committed_file_fails_without_pruning_recoverable_backup(self):
        self.assertEqual(self.run_backup().returncode, 0)
        previous, = self.bundles()
        marker = json.loads((previous / "COMPLETED.json").read_text())
        marker["completedAt"] = "2000-01-01T00:00:00+00:00"
        (previous / "COMPLETED.json").write_text(json.dumps(marker))
        self.file.unlink()
        result = self.run_backup()
        self.assertEqual(result.returncode, 1)
        self.assertEqual(self.bundles(), [previous])
        self.assertFalse(list(self.backups.glob(".incomplete-*")))
        restored = self.root / "previous-recovery"
        self.assertEqual(self.restore(previous, restored).returncode, 0)
        self.assertEqual((restored / "private-files" / WORKSPACE / self.key).read_bytes(), self.content)

    def test_inventory_size_mismatch_fails_before_completion_or_retention(self):
        old, legacy = self.old_backups()
        reference = json.loads(self.references.read_text())
        reference["byteSize"] += 1
        self.references.write_text(json.dumps(reference) + "\n")
        self.assertEqual(self.run_backup().returncode, 1)
        self.assertEqual(self.bundles(), [old])
        self.assertTrue(legacy.exists())

    def test_success_prunes_only_expired_v2_leaving_legacy(self):
        old, legacy = self.old_backups()
        self.assertEqual(self.run_backup().returncode, 0)
        self.assertFalse(old.exists())
        self.assertTrue(legacy.exists())

    def test_invalid_file_permissions_symlinks_and_digest_fail_closed(self):
        old, _ = self.old_backups()
        self.file.chmod(0o644)
        self.assertEqual(self.run_backup().returncode, 1)
        self.file.chmod(0o600)
        self.file.write_bytes(b"corrupt")
        self.assertEqual(self.run_backup().returncode, 1)
        self.file.unlink()
        self.file.symlink_to(self.identity)
        self.assertEqual(self.run_backup().returncode, 1)
        self.assertEqual(self.bundles(), [old])

    def test_configuration_requires_private_permissions_and_recipient(self):
        self.save_settings()
        self.env_file.chmod(0o644)
        result = subprocess.run(["bash", str(self.deploy / "backup.sh")], env=self.environment, capture_output=True)
        self.assertEqual(result.returncode, 1)
        self.assertFalse(self.events.exists())
        del self.settings["DURBASH_BACKUP_AGE_RECIPIENT"]
        self.assertEqual(self.run_backup().returncode, 1)
        self.assertFalse(self.events.exists())

    def test_lock_rejects_concurrent_backup_before_dump(self):
        import fcntl
        with (self.backups / ".backup.lock").open("w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.run_backup().returncode, 1)
            self.assertFalse(self.events.exists())

    def test_offsite_gets_only_encrypted_files_and_no_exported_credentials(self):
        hook = self.executable("offsite", '''import os,sys
from pathlib import Path
assert "TEST_SECRET" not in os.environ
bundle=Path(sys.argv[1])
assert set(p.name for p in bundle.iterdir()) == {"backup.tar.age","config.env.age","SHA256SUMS","COMPLETED.json"}
assert (bundle/"backup.tar.age").read_bytes().startswith(b"MOCK-AGE")
print("potential secret response must be suppressed")
''')
        self.settings["DURBASH_BACKUP_OFFSITE_HOOK"] = str(hook)
        result = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn("potential secret", result.stdout)
        bundle, = self.bundles()
        self.assertTrue((bundle / "OFFSITE_CONFIRMED.json").exists())

    def test_offsite_failure_keeps_local_bundle_and_older_backups(self):
        old, legacy = self.old_backups()
        hook = self.executable("offsite", "import sys\nsys.exit(1)\n")
        self.settings["DURBASH_BACKUP_OFFSITE_HOOK"] = str(hook)
        self.assertEqual(self.run_backup().returncode, 1)
        self.assertTrue(old.exists())
        self.assertTrue(legacy.exists())
        self.assertEqual(len(self.bundles()), 2)
        self.assertFalse(list(self.backups.glob("*/OFFSITE_CONFIRMED.json")))

    def test_tampered_bundle_never_publishes_restore_destination(self):
        self.assertEqual(self.run_backup().returncode, 0)
        bundle, = self.bundles()
        with (bundle / "backup.tar.age").open("ab") as stream:
            stream.write(b"tampered")
        destination = self.root / "restore"
        self.assertEqual(self.restore(bundle, destination).returncode, 1)
        self.assertFalse(destination.exists())

    def test_restored_database_references_require_exact_private_bytes(self):
        self.assertEqual(self.run_backup().returncode, 0)
        bundle, = self.bundles()
        destination = self.root / "restored"
        self.assertEqual(self.restore(bundle, destination).returncode, 0)
        reference = json.dumps({"workspaceId": WORKSPACE, "storageKey": self.key, "sha256": hashlib.sha256(self.content).hexdigest(), "byteSize": len(self.content)}) + "\n"
        args = [sys.executable, str(self.deploy / "backup.py"), "check-references", str(destination)]
        self.assertEqual(subprocess.run(args, input=reference, text=True, capture_output=True).returncode, 0)
        (destination / "private-files" / WORKSPACE / self.key).unlink()
        self.assertEqual(subprocess.run(args, input=reference, text=True, capture_output=True).returncode, 1)

    def test_authenticated_archive_paths_cannot_escape_restore_directory(self):
        self.assertEqual(self.run_backup().returncode, 0)
        bundle, = self.bundles()
        # Simulate a producer with access to the recipient creating an unsafe archive.
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode="w") as tar:
            member = tarfile.TarInfo("../../escaped")
            member.size = 1
            tar.addfile(member, io.BytesIO(b"x"))
        (bundle / "backup.tar.age").write_bytes(b"MOCK-AGE\n" + base64.b64encode(payload.getvalue()))
        (bundle / "SHA256SUMS").write_text("".join(hashlib.sha256((bundle / name).read_bytes()).hexdigest() + "  " + name + "\n" for name in ("backup.tar.age", "config.env.age")))
        destination = self.root / "restored"
        self.assertEqual(self.restore(bundle, destination).returncode, 1)
        self.assertFalse(destination.exists())
        self.assertFalse((self.root / "escaped").exists())

    def test_dump_precedes_file_snapshot(self):
        # The mocked pg_dump publishes a file before returning. It must be included.
        self.executable("docker", '''import os,sys,hashlib
from pathlib import Path
if "psql" in sys.argv:
 sys.stdin.read();sys.stdout.write(Path(os.environ["TEST_REFERENCES"]).read_text())
elif "pg_dump" in sys.argv:
 data=b"published-during-database-snapshot"
 target=Path("''' + str(self.files / WORKSPACE) + '''")/("''' + WORKSPACE + '''-"+hashlib.sha256(data).hexdigest()+".bin")
 target.write_bytes(data);target.chmod(0o600)
 sys.stdout.buffer.write(b"PGDMP-synthetic-database")
else: sys.stdin.buffer.read()
''')
        self.assertEqual(self.run_backup().returncode, 0)
        bundle, = self.bundles()
        destination = self.root / "restored"
        self.assertEqual(self.restore(bundle, destination).returncode, 0)
        self.assertEqual(len(list((destination / "private-files" / WORKSPACE).glob("*.bin"))), 2)


if __name__ == "__main__":
    unittest.main()
