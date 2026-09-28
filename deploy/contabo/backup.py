#!/usr/bin/env python3
"""Encrypted, atomic backup bundles; no plaintext output or application mutations."""
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import uuid


class BackupError(Exception):
    pass


def private(path, directory=False):
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if not expected(info.st_mode) or info.st_mode & 0o077:
        raise BackupError("Private paths must be regular files/directories with no group/other access")
    if path.resolve() != path.absolute():
        raise BackupError("Private paths cannot contain symlinks")


def digest(path):
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            checksum.update(chunk)
    return checksum.hexdigest()


def command(args, **kwargs):
    # Tool failures can contain URLs, tokens or paths: never relay their output.
    try:
        subprocess.run(args, check=True, stderr=subprocess.DEVNULL, **kwargs)
    except (subprocess.CalledProcessError, OSError):
        operation = "age encryption/decryption" if args[0] == "age" else "database dump" if "pg_dump" in args else "archive validation" if "pg_restore" in args else "file-reference inventory" if "psql" in args else "offsite upload"
        raise BackupError("Command failed during " + operation + "; check prerequisites and protected configuration") from None


def durable(path):
    with path.open("rb") as stream:
        os.fsync(stream.fileno())


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")
    durable(path)


def encrypt(source, target, recipient):
    with source.open("rb") as plain, target.open("xb") as encrypted:
        command(["age", "--encrypt", "--recipient", recipient], stdin=plain, stdout=encrypted)
    durable(target)


def copy_private_files(source, target):
    """After the DB snapshot, copy immutable published files; unfinished writes aren't referenced."""
    private(source, directory=True)
    target.mkdir(mode=0o700)
    uuid_pattern = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
    key_pattern = re.compile(r"(" + uuid_pattern + r")-([a-f0-9]{64})\.bin")
    for workspace in source.iterdir():
        if not re.fullmatch(uuid_pattern, workspace.name):
            raise BackupError("Unexpected entry in private file storage")
        private(workspace, directory=True)
        destination = target / workspace.name
        destination.mkdir(mode=0o700)
        for item in workspace.iterdir():
            # Temporary files are published with an atomic link before DB metadata commits.
            if re.fullmatch(uuid_pattern + "-" + uuid_pattern + r"\.tmp", item.name):
                continue
            match = key_pattern.fullmatch(item.name)
            if not match:
                raise BackupError("Unexpected entry in private workspace storage")
            private(item)
            copied = destination / item.name
            # O_NOFOLLOW closes the final-component symlink race; directories are operator-owned.
            descriptor = os.open(item, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(descriptor, "rb") as stream, copied.open("xb") as output:
                shutil.copyfileobj(stream, output)
            if digest(copied) != match.group(2):
                raise BackupError("Private file content does not match its immutable storage key")


def create(script_dir, env_file):
    private(env_file)
    env = os.environ
    database = env.get("POSTGRES_DB", "")
    user = env.get("POSTGRES_USER", "")
    if not all(re.fullmatch(r"[a-z][a-z0-9_]{2,62}", value) for value in (database, user)):
        raise BackupError("POSTGRES_DB and POSTGRES_USER must be lowercase SQL identifiers")
    recipient = env.get("DURBASH_BACKUP_AGE_RECIPIENT", "")
    if not re.fullmatch(r"age1[0-9a-z]{20,200}", recipient):
        raise BackupError("Set DURBASH_BACKUP_AGE_RECIPIENT to the independent recovery public key")
    if not shutil.which("age"):
        raise BackupError("Install age before enabling encrypted backups")
    backup_dir = Path(env.get("DURBASH_BACKUP_DIR", "/var/backups/durbash-loan"))
    files = Path(env.get("DURBASH_BACKUP_PRIVATE_FILES_DIR", str(script_dir / "private-files")))
    retention = env.get("DURBASH_BACKUP_RETENTION_DAYS", "14")
    if not backup_dir.is_absolute() or not files.is_absolute() or not retention.isdigit() or not 1 <= int(retention) <= 3650:
        raise BackupError("Use absolute backup/file directories and retention of 1–3650 days")
    private(files, directory=True)
    backup_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    private(backup_dir, directory=True)
    if backup_dir == files or files in backup_dir.parents or backup_dir in files.parents:
        raise BackupError("Backup and private file storage must be separate directories")
    hook = env.get("DURBASH_BACKUP_OFFSITE_HOOK", "")
    if hook and (not Path(hook).is_absolute() or not os.access(hook, os.X_OK)):
        raise BackupError("Offsite hook must be an absolute executable path")
    lock_fd = os.open(backup_dir / ".backup.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock_fd, "r+") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise BackupError("Another backup is running") from None
        config_digest = digest(env_file)
        now = dt.datetime.now(dt.timezone.utc)
        name = database + "_v2_" + now.strftime("%Y%m%dT%H%M%SZ_") + uuid.uuid4().hex
        destination = backup_dir / name
        compose = ["docker", "compose", "--project-name", "durbash-loan", "--env-file", str(env_file), "--file", str(script_dir / "compose.yaml")]
        with tempfile.TemporaryDirectory(prefix=".incomplete-", dir=backup_dir) as temporary:
            scratch = Path(temporary)
            payload = scratch / "payload"
            payload.mkdir(mode=0o700)
            dump = payload / "database.dump"
            # Capture already-committed references before the dump. Under the immutable,
            # write-before-metadata/no-GC contract, later commits only add files that
            # the subsequent full traversal will also copy. Missing prior bytes must
            # stop completion/retention even when every remaining file hashes correctly.
            inventory = scratch / "file-references.jsonl"
            query = "BEGIN READ ONLY;\nSET LOCAL statement_timeout = '60000ms';\n" + (script_dir / "backup-file-references.sql").read_text() + "\nCOMMIT;\n"
            with inventory.open("xb") as stream:
                command(compose + ["exec", "-T", "postgres", "psql", "-X", "--no-password", "--username", user, "--dbname", database, "--set", "ON_ERROR_STOP=1", "--tuples-only", "--no-align", "--quiet"], input=query.encode("utf-8"), stdout=stream)
            # Ordering is the consistency boundary: committed DB references precede this file copy.
            with dump.open("xb") as stream:
                command(compose + ["exec", "-T", "postgres", "pg_dump", "--no-password", "--username", user, "--dbname", database, "--format=custom", "--compress=6"], stdout=stream)
            with dump.open("rb") as stream:
                command(compose + ["exec", "-T", "postgres", "pg_restore", "--file=/dev/null"], stdin=stream, stdout=subprocess.DEVNULL)
            copy_private_files(files, payload / "private-files")
            with inventory.open(encoding="utf-8") as references:
                verify_references(payload, references)
            checksums = {str(path.relative_to(payload)): digest(path) for path in sorted(payload.rglob("*")) if path.is_file()}
            write_json(payload / "manifest.json", {"formatVersion": 2, "database": database, "sha256": checksums})
            archive = scratch / "payload.tar"
            with tarfile.open(archive, "w") as tar:
                for child in sorted(payload.iterdir()):
                    tar.add(child, arcname=child.name, recursive=True)
            output = scratch / "completed"
            output.mkdir(mode=0o700)
            encrypt(archive, output / "backup.tar.age", recipient)
            encrypt(env_file, output / "config.env.age", recipient)
            if digest(env_file) != config_digest:
                raise BackupError("Protected configuration changed during backup; retry with stable configuration")
            checksum_file = output / "SHA256SUMS"
            checksum_file.write_text("".join(digest(output / item) + "  " + item + "\n" for item in ("backup.tar.age", "config.env.age")), encoding="ascii")
            durable(checksum_file)
            write_json(output / "COMPLETED.json", {"formatVersion": 2, "completedAt": dt.datetime.now(dt.timezone.utc).isoformat(), "database": database, "offsiteConfigured": bool(hook)})
            sync_directory(output)
            output.rename(destination)
            sync_directory(backup_dir)
        if hook:
            # The hook sees only encrypted artifacts; do not pass exported database/provider secrets.
            command([hook, str(destination)], env={"PATH": os.defpath}, stdout=subprocess.DEVNULL)
            write_json(destination / "OFFSITE_CONFIRMED.json", {"confirmedAt": dt.datetime.now(dt.timezone.utc).isoformat()})
            sync_directory(destination)
        else:
            print("Offsite backup is PENDING: configure and verify DURBASH_BACKUP_OFFSITE_HOOK.")
        # Never prune legacy .dump backups, incomplete work, or directories with an invalid marker.
        cutoff = now - dt.timedelta(days=int(retention))
        pattern = re.compile(re.escape(database) + r"_v2_\d{8}T\d{6}Z_[a-f0-9]{32}")
        for previous in backup_dir.iterdir():
            if previous == destination or not pattern.fullmatch(previous.name) or previous.is_symlink() or not previous.is_dir():
                continue
            try:
                marker = json.loads((previous / "COMPLETED.json").read_text())
                completed = dt.datetime.fromisoformat(marker["completedAt"])
                if marker["formatVersion"] == 2 and marker["database"] == database and completed < cutoff:
                    shutil.rmtree(previous)
            except (OSError, ValueError, KeyError, TypeError):
                continue
        print("Encrypted backup completed: " + destination.name)


def restore(bundle, identity, destination):
    """Decrypt and verify into a NEW private directory; never touch a database or live files."""
    private(bundle, directory=True)
    private(identity)
    if destination.exists() or not destination.is_absolute():
        raise BackupError("Recovery destination must be a new absolute directory")
    marker = json.loads((bundle / "COMPLETED.json").read_text())
    if marker.get("formatVersion") != 2:
        raise BackupError("Unsupported backup format")
    expected = {"backup.tar.age", "config.env.age"}
    entries = (bundle / "SHA256SUMS").read_text().splitlines()
    parsed = {}
    for line in entries:
        match = re.fullmatch(r"([a-f0-9]{64})  (backup\.tar\.age|config\.env\.age)", line)
        if not match or match[2] in parsed:
            raise BackupError("Invalid encrypted backup checksum list")
        parsed[match[2]] = match[1]
    if set(parsed) != expected or any(digest(bundle / name) != value for name, value in parsed.items()):
        raise BackupError("Encrypted backup checksum mismatch")
    with tempfile.TemporaryDirectory(prefix=".restore-", dir=destination.parent) as temporary:
        scratch = Path(temporary)
        archive = scratch / "payload.tar"
        output = scratch / "verified"
        output.mkdir(mode=0o700)
        with archive.open("xb") as stream:
            command(["age", "--decrypt", "--identity", str(identity), str(bundle / "backup.tar.age")], stdout=stream)
        with tarfile.open(archive, "r:") as tar:
            seen = set()
            for member in tar:
                path = Path(member.name)
                if path.is_absolute() or ".." in path.parts or member.name in seen or not (member.isfile() or member.isdir()) or path.parts[0] not in {"database.dump", "manifest.json", "private-files"}:
                    raise BackupError("Invalid backup archive member")
                seen.add(member.name)
                target = output / path
                if member.isdir():
                    target.mkdir(mode=0o700, parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    with tar.extractfile(member) as source, target.open("xb") as stream:
                        shutil.copyfileobj(source, stream)
        manifest = json.loads((output / "manifest.json").read_text())
        actual = {str(path.relative_to(output)): digest(path) for path in output.rglob("*") if path.is_file() and path.name != "manifest.json"}
        if manifest.get("formatVersion") != 2 or manifest.get("sha256") != actual or "database.dump" not in actual or manifest.get("database") != marker.get("database"):
            raise BackupError("Restored content manifest mismatch")
        # Repeat original digest/path checks, including immutable filenames, before acceptance.
        copy_private_files(output / "private-files", scratch / "file-check")
        with (output / "config.env").open("xb") as stream:
            command(["age", "--decrypt", "--identity", str(identity), str(bundle / "config.env.age")], stdout=stream)
        output.rename(destination)
    print("Recovery files decrypted and verified; database restore and application acceptance remain required.")


def verify_references(directory, references):
    """Check an inventory against staged or restored bytes without printing identifiers."""
    private(directory, directory=True)
    count = 0
    uuid_pattern = r"[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}"
    for line in references:
        value = json.loads(line)
        if not isinstance(value, dict):
            raise BackupError("Invalid database file reference")
        workspace, key = value.get("workspaceId"), value.get("storageKey")
        checksum, size = value.get("sha256"), value.get("byteSize")
        if not isinstance(workspace, str) or not re.fullmatch(uuid_pattern, workspace) or not isinstance(key, str) or not re.fullmatch(uuid_pattern + r"-[a-f0-9]{64}\.bin", key) or not isinstance(checksum, str) or not re.fullmatch(r"[a-f0-9]{64}", checksum) or type(size) is not int or size < 1:
            raise BackupError("Invalid database file reference")
        file = directory / "private-files" / workspace / key
        private(file)
        if file.stat().st_size != size or digest(file) != checksum or not key.endswith("-" + checksum + ".bin"):
            raise BackupError("Database references missing or mismatched private bytes")
        count += 1
    return count


def check_references(directory):
    """The final recovery check must use references from the RESTORED database."""
    count = verify_references(directory, sys.stdin)
    print("Restored database private file references verified: " + str(count))


def main():
    os.umask(0o077)
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "check-config":
            private(Path(sys.argv[2]).absolute())
        elif len(sys.argv) == 3 and sys.argv[1] == "check-references":
            check_references(Path(sys.argv[2]).absolute())
        elif len(sys.argv) == 4 and sys.argv[1] == "create":
            create(Path(sys.argv[2]).absolute(), Path(sys.argv[3]).absolute())
        elif len(sys.argv) == 5 and sys.argv[1] == "restore":
            restore(Path(sys.argv[2]).absolute(), Path(sys.argv[3]).absolute(), Path(sys.argv[4]))
        else:
            raise BackupError("Usage: backup.py restore BUNDLE IDENTITY NEW_ABSOLUTE_DIRECTORY")
    except BackupError as error:
        # BackupError messages are fixed operational text, never external error contents.
        print("Backup/recovery failed: " + str(error), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, tarfile.TarError):
        # Details from file parsing/external tooling may contain secrets. Deliberately generic.
        print("Backup/recovery failed; verify prerequisites, private permissions, free space and protected settings. No older backups were pruned before completion.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
