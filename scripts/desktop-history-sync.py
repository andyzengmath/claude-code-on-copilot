#!/usr/bin/env python3
"""Mirror local Claude Desktop Code metadata, never conversation transcripts."""

import argparse
import contextlib
import errno
import fcntl
import functools
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import stat
import subprocess
import sys
import tempfile
import time
import uuid


FIELDS = {
    "recordKind", "sessionId", "cliSessionId", "cwd", "originCwd",
    "worktreePath", "worktreeName", "createdAt", "lastActivityAt",
    "title", "titleSource", "titleSetAtMs", "effort", "isArchived",
    "completedTurns", "sourceBranch", "branch", "lastAssistantUuid",
    "lastAssistantCliSessionId", "lastTurnEdgeAt", "lastTurnReport",
    "forkedFromSessionId", "forkedAtMessageUuid", "lineageDetached", "peerMessaged",
}
# Approval modes that follow a session between profiles. bypassPermissions,
# which skips every approval, is never carried over.
MODES = {"default", "acceptEdits", "plan", "auto"}
# A model ID: a letter or digit, then letters, digits and . _ : @ / [ ] -.
MODEL_ID = r"[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]*"
# The model is chosen per profile, since a gateway may not serve every model.
# A new copy starts on the source's model, translated by config["model_map"].
HISTORY_FIELDS = {
    "prs": [{
        "provider": str, "host": str, "repo": str, "prNumber": int,
        "branch": str, "baseRef": str, "url": str, "state": str,
        "own": bool, "mergedSeenAt": int,
    }],
    "workedBranches": [str],
    "writtenBranches": [str],
    "folderPlace": {
        "cwd": str, "realPath": str, "origin": {"cwd": str, "realPath": str},
    },
    "spawnSeed": {"worktreeHookBased": bool, "hostHookTree": str},
    "spawnedFrom": {
        "sessionId": str, "name": str, "title": str, "taskId": str,
        "sideSession": bool, "sharedCheckout": bool, "deletedParent": bool,
        "sharedFolder": bool, "userFork": bool, "handOff": bool,
        "wakeParent": bool, "btw": bool,
    },
    "startChain": {"firstSessionId": str, "depth": int},
    "sideSessionNotes": [{
        "at": int, "batch": int, "messageUuid": str, "report": str,
        "sessionId": str, "title": str, "userFork": bool,
    }],
    "peerReceipts": [{
        "messageId": str, "toolUseId": str, "targetSessionId": str,
        "sentAt": int, "delivery": str, "deliveredAt": int, "readAt": int,
        "repliedAt": int, "reason": str, "reasonCode": str,
    }],
    "priorCliSessionIds": [str],
    "rewindEdges": [{
        "at": int, "child": str, "cwd": str, "forkPoint": str,
        "id": str, "parent": str,
    }],
    "clearHistory": {
        "current": {"byRewind": bool, "clearedAt": int, "id": str, "parent": str},
        "left": [{
            "boxAfterAnswer": bool, "cliSessionId": str, "folder": str, "id": str,
        }],
    },
}
FIELDS.update(HISTORY_FIELDS)
UUID_PATTERN = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
RECORD_NAME = re.compile(r"local_(" + UUID_PATTERN + r")\.json$")
DELETED_NAME = re.compile(r"deleted_(" + UUID_PATTERN + r")(?:\.json)?$")
MAX_RECORD_BYTES = 10 * 1024 * 1024
LABEL = "com.claude-code-copilot.history-sync"
INTERVAL_SECONDS = 5
STALE_AFTER_SECONDS = 12 * INTERVAL_SECONDS


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(uuid.UUID(value)) == value
    except ValueError:
        return False


def read_bytes(file):
    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_RECORD_BYTES:
            raise ValueError("Not a regular, bounded metadata file: " + str(file))
        raw = stream.read(MAX_RECORD_BYTES + 1)
        after = os.fstat(stream.fileno())
    current = file.lstat()
    if (before.st_ino, before.st_size, before.st_mtime_ns) != (
        after.st_ino, after.st_size, after.st_mtime_ns
    ) or (after.st_ino, after.st_mtime_ns) != (current.st_ino, current.st_mtime_ns):
        raise ValueError("Metadata changed while reading: " + str(file))
    return raw


def private_directory(directory):
    directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("Unsafe storage directory: " + str(directory))
    os.chmod(directory, 0o700)


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_write(file, raw):
    fd, temporary = tempfile.mkstemp(prefix=".history-sync-", dir=file.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, file)
        sync_directory(file.parent)
    finally:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)


def encode(value):
    return (json.dumps(value, sort_keys=True, indent=2, allow_nan=False) + "\n").encode()


@contextlib.contextmanager
def locked(file, create=False):
    flags = os.O_RDWR | os.O_CREAT if create else os.O_RDONLY
    fd = os.open(file, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Unsafe lock file: " + str(file))
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in (errno.EAGAIN, errno.EACCES):
                raise
            yield False
        else:
            yield True
    finally:
        os.close(fd)


def validate_namespace(value):
    directory = Path(value)
    if not directory.is_absolute() or ".." in directory.parts:
        raise ValueError("Namespace must be an absolute path")
    if (directory.parent.parent.name != "claude-code-sessions"
            or not valid_uuid(directory.name) or not valid_uuid(directory.parent.name)):
        raise ValueError("Expected claude-code-sessions/<account UUID>/<org UUID>")
    for candidate in [directory, *list(directory.parents)[:3]]:
        if candidate.is_symlink() or not candidate.is_dir():
            raise ValueError("Unsafe or missing namespace: " + str(candidate))
    return directory


def project_folder(path):
    # The name of the folder in ~/.claude/projects where Claude Code saves a path's transcripts.
    return re.sub(r"[^a-zA-Z0-9]", "-", path)


def transcript_index(root):
    # Symlinked folders and transcripts don't count, as in transcript_exists, and
    # an unreadable folder must not hide the transcripts in the others.
    names = set()
    with os.scandir(root) as folders:
        for folder in folders:
            with contextlib.suppress(OSError):
                if folder.is_dir(follow_symlinks=False):
                    with os.scandir(folder.path) as files:
                        names.update(file.name for file in files if file.is_file(follow_symlinks=False))
    return names


def transcript_exists(record, root, index):
    name = record["cliSessionId"] + ".jsonl"
    for field in ("cwd", "originCwd", "worktreePath"):
        folder = record.get(field)
        if not isinstance(folder, str) or not os.path.isabs(folder):
            continue
        directory = root / project_folder(folder)
        transcript = directory / name
        if not directory.is_symlink() and not transcript.is_symlink() and transcript.is_file():
            return True
    # Its file name is the session's UUID, so a transcript under another folder is
    # still this session's: Claude Code saves it under the resolved path of a folder
    # opened through a symlink, and a folder can move or be deleted.
    return name in index()


def project_history(value, schema):
    if isinstance(schema, type):
        if type(value) is not schema:
            raise ValueError("Invalid history field type")
        return value
    if isinstance(schema, list):
        if not isinstance(value, list):
            raise ValueError("Invalid history list")
        return [project_history(item, schema[0]) for item in value]
    if not isinstance(value, dict):
        raise ValueError("Invalid history object")
    return {key: project_history(item, schema[key])
            for key, item in value.items() if key in schema}


def projection(record, name, transcripts, index):
    if not isinstance(record, dict) or record.get("recordKind") != "ccd":
        raise ValueError("Not a local Code record")
    if (record.get("sessionId") != name[:-5]
            or not valid_uuid(record.get("cliSessionId"))
            or not isinstance(record.get("cwd"), str)
            or not os.path.isabs(record["cwd"])):
        raise ValueError("Invalid local session identity")
    if (any(key.lower().startswith("ssh") and value for key, value in record.items())
            or record.get("backend", {}).get("kind", "local") != "local"
            or record.get("isRemote") or record.get("environmentId")):
        raise ValueError("Remote sessions are not synchronized")
    if not transcript_exists(record, transcripts, index):
        raise ValueError("Local transcript is missing")
    projected = {key: value for key, value in record.items() if key in FIELDS}
    for key, schema in HISTORY_FIELDS.items():
        if key in record:
            projected[key] = project_history(record[key], schema)
    encode(projected)
    return projected


def snapshot(directory, transcripts, index):
    records, present, deleted = {}, set(), set()
    for entry in directory.iterdir():
        tombstone = DELETED_NAME.fullmatch(entry.name)
        if tombstone:
            deleted.add("local_" + tombstone[1] + ".json")
        if not RECORD_NAME.fullmatch(entry.name):
            continue
        present.add(entry.name)
        try:
            raw = read_bytes(entry)
            record = json.loads(raw)
            projected = projection(record, entry.name, transcripts, index)
            fingerprint = hashlib.sha256(encode(projected)).hexdigest()
            records[entry.name] = (record, projected, fingerprint, raw)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return records, present, deleted


def load_state(directory, pair):
    try:
        state = json.loads(read_bytes(directory / "state.json"))
    except FileNotFoundError:
        return {"version": 3, "pair": pair, "sessions": {}}
    if (not isinstance(state, dict) or state.get("version") not in (1, 2, 3)
            or state.get("pair") != pair or not isinstance(state.get("sessions"), dict)):
        raise ValueError("Invalid sync state or changed account pair; preserve the state and investigate")
    for name, row in state["sessions"].items():
        if (not RECORD_NAME.fullmatch(name) or not isinstance(row, dict)
                or any(row.get(side) is not None and not re.fullmatch(r"[0-9a-f]{64}", row[side])
                       for side in ("left", "right"))):
            raise ValueError("Invalid session baseline in sync state")
        pending = row.get("pending")
        if pending is not None and (
            not isinstance(pending, dict)
            or pending.get("side") not in ("left", "right")
            or not isinstance(pending.get("staging"), str)
            or not re.fullmatch(r"\.history-sync-[0-9a-f]{32}\.pending", pending["staging"])
            or not isinstance(pending.get("fingerprint"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", pending["fingerprint"])
            # A first copy's approval mode and uncopied-mode marker, which older versions didn't write.
            # The marker names the source, and comes only with the Manual a copy starts in instead.
            or ("mode" in pending and (not isinstance(pending["mode"], str) or pending["mode"] not in MODES))
            or ("mode_changes" in pending
                and (pending.get("mode") != "default"
                     or pending["mode_changes"] != ["right" if pending["side"] == "left" else "left"]))
            # A first copy's staged file and folder inode numbers, which older versions didn't write either.
            or ("staged_inode" in pending) != ("folder_inode" in pending)
            or ("staged_inode" in pending and "mode" not in pending)
            or any(key in pending and (type(pending[key]) is not int or pending[key] < 0)
                   for key in ("staged_inode", "folder_inode"))
        ):
            raise ValueError("Invalid pending metadata publication")
    modes, changes = state.get("modes", {}), state.get("mode_changes", {})
    if (not isinstance(modes, dict) or not isinstance(changes, dict)
            or any(not RECORD_NAME.fullmatch(name) or not isinstance(mode, str) or mode not in MODES
                   for name, mode in modes.items())
            or any(not RECORD_NAME.fullmatch(name) or sides not in (["left"], ["right"], ["left", "right"])
                   for name, sides in changes.items())):
        raise ValueError("Invalid approval-mode baseline in sync state")
    mode_writes = state.get("pending_modes", {})
    if (not isinstance(mode_writes, dict)
            or any(not RECORD_NAME.fullmatch(name) or not isinstance(write, dict)
                   or write.get("side") not in ("left", "right")
                   or not isinstance(write.get("to"), str) or write["to"] not in MODES
                   for name, write in mode_writes.items())):
        raise ValueError("Invalid pending approval-mode write in sync state")
    return state


def backup(directory, name, side, raw):
    folder = directory / "backups" / name[:-5]
    private_directory(folder.parent)
    private_directory(folder)
    file = folder / (str(time.time_ns()) + "-" + side + "-" + uuid.uuid4().hex + ".json")
    atomic_write(file, raw)
    if "conflict" not in side:
        ordinary = sorted(
            candidate for candidate in folder.iterdir()
            if re.fullmatch(r"\d+-(?:left|right)-[0-9a-f]{32}\.json", candidate.name)
        )
        for candidate in ordinary[:-20]:
            candidate.unlink()


def approval_mode(record):
    # Desktop writes a string; anything else is left alone, like an unknown mode.
    mode = record.get("permissionMode")
    return mode if isinstance(mode, str) else None


def adopt_copied_mode(state, name, pending):
    """Make a published first copy's approval mode, and any uncopied-mode marker, the session's."""
    if "mode" in pending:
        state.setdefault("modes", {})[name] = pending["mode"]
        if "mode_changes" in pending:
            state.setdefault("mode_changes", {})[name] = list(pending["mode_changes"])
        else:
            state.setdefault("mode_changes", {}).pop(name, None)


def published_identity(root, name):
    """The inode numbers of a record and of its folder, to compare with a staged copy's."""
    # Inode numbers only, not device numbers: macOS assigns those at mount, so they can change
    # across the reboot that often follows an interrupted run, and both files sit in that one folder.
    # This relies on APFS and HFS+ not reusing inode numbers, so that a record restored there can't
    # take the published one's.
    try:
        return [(root / name).lstat().st_ino, root.lstat().st_ino]
    except OSError:
        return None


def sync_history(config, dry_run=False, resolve=None):
    left = validate_namespace(config["left"])
    right = validate_namespace(config["right"])
    if left.parents[2] == right.parents[2]:
        raise ValueError("The two namespaces must belong to separate Desktop profiles")
    transcripts = Path(config["transcripts"])
    if not transcripts.is_absolute() or transcripts.is_symlink() or not transcripts.is_dir():
        raise ValueError("Missing or unsafe shared transcript directory")
    directory = Path(config["state_dir"])
    if not directory.is_absolute():
        raise ValueError("The state directory must be an absolute path")
    model_map = config.get("model_map", {})
    if (not isinstance(model_map, dict) or any(
            side not in ("left", "right") or not isinstance(models, dict)
            or not all(isinstance(key, str) and isinstance(value, str) for key, value in models.items())
            for side, models in model_map.items())):
        raise ValueError("model_map must map left or right to {model: model} pairs")
    pair = [str(left), str(right), str(transcripts)]
    result = dict(copied=0, updated=0, conflicts=0, deferred=0, skipped=0)
    resolutions = resolve or {}
    if any(not RECORD_NAME.fullmatch(name) or side not in ("left", "right")
           for name, side in resolutions.items()):
        raise ValueError("A resolution must name a local session and left or right")
    if not dry_run:
        private_directory(directory)
    with contextlib.ExitStack() as stack:
        if not dry_run or (directory / "sync.lock").exists():
            if not stack.enter_context(locked(directory / "sync.lock", create=not dry_run)):
                return {**result, "deferred": 1}
        state = load_state(directory, pair)
        # Version 2 fingerprints leave out the model. Version 3 recovers first copies by rules that
        # 1.1.1 and older don't know, such as the inodes in pending copies. Older copies accept only
        # the versions they know, so once this version has run, they stop instead of misreading the
        # baselines or recovering by weaker rules.
        state["version"] = 3
        writable = {
            side: stack.enter_context(locked(root.parents[2] / "running-app.lock"))
            for side, root in (("left", left), ("right", right))
        }
        # Desktop keeps sessions whose old transcripts Claude Code has deleted, so
        # list the project folders at most once per run, and only if one is needed.
        index = functools.lru_cache(maxsize=None)(lambda: transcript_index(transcripts))
        lrecords, lpresent, ldeleted = snapshot(left, transcripts, index)
        rrecords, rpresent, rdeleted = snapshot(right, transcripts, index)
        result["skipped"] = len(lpresent - lrecords.keys()) + len(rpresent - rrecords.keys())
        # The side of each session that this run writes, or in a dry run would write.
        touched = {}
        for name in sorted(lpresent | rpresent | state["sessions"].keys()):
            old = state["sessions"].get(name, {})
            pending = old.get("pending")
            if pending:
                root = left if pending["side"] == "left" else right
                staging = root / pending["staging"]
                old = {key: value for key, value in old.items() if key != "pending"}
                # A first copy, into a side the session was never seen on, publishes an approval
                # mode too; an update keeps the destination's own.
                first_copy = not old.get("seen_" + pending["side"])
                try:
                    staged_stat = staging.lstat()
                except FileNotFoundError:
                    # Renaming consumes the staged file, so publication most likely occurred.
                    old.update(left=pending["fingerprint"], right=pending["fingerprint"],
                               seen_left=True, seen_right=True)
                    if first_copy:
                        # Restoring the destination's folder from a backup removes the staged file
                        # too, so the copy's mode becomes the baseline only while the destination
                        # still shows the copy as published: its metadata and mode, in the file the
                        # staged one became, in the same folder. Otherwise, as for a copy recorded
                        # without those inodes by an older version, the sync can't tell what
                        # happened, and holds both sides until they agree, which they may already do.
                        published = (lrecords if pending["side"] == "left" else rrecords).get(name)
                        identity = [pending.get("staged_inode"), pending.get("folder_inode")]
                        if ("mode" in pending and published
                                and not changed_since(published, pending["fingerprint"])
                                and approval_mode(published[0]) == pending["mode"]
                                and published_identity(root, name) == identity):
                            adopt_copied_mode(state, name, pending)
                        else:
                            state.setdefault("mode_changes", {})[name] = ["left", "right"]
                            if name in (lpresent if pending["side"] == "left" else rpresent):
                                # Its metadata is just as uncertain. The source then counts as changed,
                                # so a destination that differs from the published copy, perhaps restored
                                # with another title, is a conflict with backups, while one that still
                                # matches it takes the source's later edits.
                                old.pop("right" if pending["side"] == "left" else "left")
                else:
                    if not stat.S_ISREG(staged_stat.st_mode):
                        raise ValueError("Unsafe staged metadata file")
                    if not writable[pending["side"]]:
                        result["deferred"] += 1
                        continue
                    if first_copy:
                        # The copy was never published, and no mode both sides agreed on exists, so both
                        # wait until they agree, even with nothing on that side yet: a record restored
                        # there later must not raise either. A copy published later replaces the hold.
                        state.setdefault("mode_changes", {})[name] = ["left", "right"]
                        if name in (lpresent if pending["side"] == "left" else rpresent):
                            # Saved with the hold, before the staged file is removed, so that a record
                            # deleted there after an interrupted cleanup isn't copied again.
                            old["seen_" + pending["side"]] = True
                    if not dry_run:
                        state["sessions"][name] = old
                        atomic_write(directory / "state.json", encode(state))
                        staging.unlink()
                        sync_directory(root)
            if (name in lpresent and name in rpresent and name not in state.get("modes", {})
                    and not all(old.get("seen_" + side) or old.get(side) for side in ("left", "right"))):
                # Found on a side the session was never seen on, which this sync didn't publish, for
                # example restored there after a first copy that left no pending entry. No mode both
                # sides agreed on exists, so both wait until they agree, instead of the Manual assumed
                # for copies by earlier versions, whose rows know both sides.
                state.setdefault("mode_changes", {})[name] = ["left", "right"]
            observed = {
                **old,
                "seen_left": bool(old.get("seen_left") or name in lpresent),
                "seen_right": bool(old.get("seen_right") or name in rpresent),
            }
            state["sessions"][name] = observed
            lrecord, rrecord = lrecords.get(name), rrecords.get(name)
            if (old.get("excluded") or name in ldeleted | rdeleted
                    or ((old.get("seen_left") or old.get("left")) and name not in lpresent)
                    or ((old.get("seen_right") or old.get("right")) and name not in rpresent)):
                state["sessions"][name] = {**observed, "excluded": True}
                continue
            if name in lpresent - lrecords.keys() or name in rpresent - rrecords.keys():
                continue
            lh, rh = (lrecord[2] if lrecord else None), (rrecord[2] if rrecord else None)
            if lh == rh:
                state["sessions"][name] = {
                    "left": lh, "right": rh,
                    "seen_left": name in lpresent, "seen_right": name in rpresent,
                }
                continue
            lchanged = changed_since(lrecord, old.get("left"))
            rchanged = changed_since(rrecord, old.get("right"))
            chosen = resolutions.get(name)
            if lrecord and rrecord and not chosen and (not old or (lchanged and rchanged)):
                result["conflicts"] += 1
                if old.get("conflict") != [lh, rh]:
                    if not dry_run:
                        backup(directory, name, "left-conflict", lrecord[3])
                        backup(directory, name, "right-conflict", rrecord[3])
                    # Also in a dry run, so that its mode pass leaves the session alone, as a real run's does.
                    state["sessions"][name] = {**observed, "conflict": [lh, rh]}
                continue
            source_side = chosen or ("left" if lchanged and lrecord else "right")
            target_side = "right" if source_side == "left" else "left"
            source, target = (lrecord, rrecord) if source_side == "left" else (rrecord, lrecord)
            source_dir, target_dir = (left, right) if source_side == "left" else (right, left)
            if not source:
                continue
            if not writable[target_side]:
                result["deferred"] += 1
                continue
            try:
                if read_bytes(source_dir / name) != source[3]:
                    result["deferred"] += 1
                    continue
            except (OSError, ValueError):
                result["deferred"] += 1
                continue
            operation = "updated" if target else "copied"
            if not dry_run:
                if target:
                    backup(directory, name, target_side, target[3])
                mode = approval_mode(source[0])
                merged = {key: value for key, value in target[0].items() if key not in FIELDS} if target else {
                    "permissionMode": mode if mode in MODES else "default",
                }
                merged.update(source[1])
                model = source[0].get("model")
                if not target and isinstance(model, str):
                    merged["model"] = model_map.get(target_side, {}).get(model, model)
                if target and "prs" in source[1]:
                    prs = []
                    for pr in source[1]["prs"]:
                        previous = next((
                            item for item in target[0].get("prs", [])
                            if all(item.get(key) == pr.get(key)
                                   for key in ("provider", "host", "repo", "prNumber"))
                        ), {})
                        local = {key: value for key, value in previous.items()
                                 if key not in HISTORY_FIELDS["prs"][0]}
                        prs.append({**local, **pr})
                    merged["prs"] = prs
                pending = {
                    "side": target_side,
                    "staging": ".history-sync-" + uuid.uuid4().hex + ".pending",
                    "fingerprint": source[2],
                }
                if not target:
                    # A new copy also publishes the approval mode it starts in. That becomes the
                    # baseline only once the copy is published, in this run or when recovery finds the
                    # staged file consumed, so that a failed rename leaves no false baseline behind.
                    pending["mode"] = merged["permissionMode"]
                    if mode != merged["permissionMode"]:
                        # bypassPermissions or an unknown mode isn't carried, so its side counts
                        # as changed, as the mode pass would record.
                        pending["mode_changes"] = [source_side]
                staging = target_dir / pending["staging"]
                observed["pending"] = pending
                try:
                    atomic_write(staging, encode(merged))
                    if not target:
                        # Renaming keeps the staged file's inode, so recovery can tell the published
                        # record from one restored there, and this folder from a replaced one.
                        pending["staged_inode"] = staging.lstat().st_ino
                        pending["folder_inode"] = target_dir.lstat().st_ino
                    atomic_write(directory / "state.json", encode(state))
                except BaseException:
                    with contextlib.suppress(OSError, ValueError, TypeError):
                        saved = load_state(directory, pair)["sessions"].get(name, {})
                        if saved.get("pending") != pending:
                            staging.unlink()
                            sync_directory(target_dir)
                    raise
                os.replace(staging, target_dir / name)
                sync_directory(target_dir)
                adopt_copied_mode(state, name, pending)
            touched[name] = target_side
            result[operation] += 1
            state["sessions"][name] = {
                "left": source[2], "right": source[2],
                "seen_left": True, "seen_right": True,
            }
        sync_modes(state, {"left": lrecords, "right": rrecords}, touched, {"left": left, "right": right},
                   writable, directory, result, dry_run)
        if not dry_run:
            state["last_run_at"] = time.time()
            state["last_result"] = result
            atomic_write(directory / "state.json", encode(state))
    return result


def changed_since(entry, baseline):
    """Whether a side's snapshot entry no longer matches its baseline fingerprint."""
    fingerprint = entry[2] if entry else None
    if fingerprint == baseline or entry is None or "model" not in entry[0]:
        return fingerprint != baseline
    # Version 1 fingerprints also covered the model. A side whose record still matches
    # one, saved before an update or by an interrupted older run, hasn't changed.
    try:
        return hashlib.sha256(encode({**entry[1], "model": entry[0]["model"]})).hexdigest() != baseline
    except ValueError:
        return True


def sync_modes(state, snapshots, touched, roots, writable, directory, result, dry_run):
    """Carry a session's approval mode to the other profile once it changes on one side only."""
    modes = state.setdefault("modes", {})
    # The sides whose mode changed since both sides last agreed, kept until they agree again.
    changes = state.setdefault("mode_changes", {})
    # A mode write is recorded here before it is made, so that if the run stops before saving
    # the state, the next run can tell that write from a change the user has made since.
    mode_writes = state.setdefault("pending_modes", {})
    for name, row in state["sessions"].items():
        if row.get("excluded"):
            # Nothing is synchronized for it again, so its entry would never be cleared.
            mode_writes.pop(name, None)
            continue
        # Only records the snapshot accepted, read again if this run's metadata pass wrote them.
        records, raws = {}, {}
        for side, root in roots.items():
            if touched.get(name) == side:
                with contextlib.suppress(OSError, ValueError):
                    raws[side] = read_bytes(root / name)
                    records[side] = json.loads(raws[side])
            elif name in snapshots[side]:
                records[side], raws[side] = snapshots[side][name][0], snapshots[side][name][3]
        if len(records) != 2 or not all(isinstance(record, dict) for record in records.values()):
            continue
        current = {side: approval_mode(record) for side, record in records.items()}
        write = mode_writes.pop(name, None)
        # A 1.1.0 copy that ran since kept the entry without reading it, and may have recorded
        # later changes, so the entry counts only while mode_changes still holds just the side
        # whose mode it copies.
        if write and changes.get(name) != ["left" if write["side"] == "right" else "right"]:
            write = None
        if write and current[write["side"]] == write["to"]:
            # The write was made, so both sides last agreed on its mode.
            modes[name] = write["to"]
            changes.pop(name, None)
        elif write:
            # The write wasn't made, or the user has changed that side since, perhaps back to the
            # mode it had: the two look alike. Either way both sides have changed, so neither is
            # written until they agree. That holds even a write that would lower permissions,
            # since making it now could override a mode the user chose.
            changes[name] = ["left", "right"]
        if current["left"] == current["right"] and current["left"] in MODES:
            modes[name] = current["left"]
            changes.pop(name, None)
            continue
        # Earlier versions started every copy in Manual (default) mode and kept no baseline.
        baseline = modes.get(name, "default")
        # A side stays changed even if it returns to the baseline or passes through
        # bypassPermissions, so that an older change on the other side can't overwrite it.
        changed = sorted(set(changes.get(name, [])) | {side for side in roots if current[side] != baseline})
        changes[name] = changed
        # A session in bypassPermissions (or an unknown mode) on either side is left alone,
        # and so is one whose metadata is in conflict or still being published.
        if (len(changed) != 1 or any(mode not in MODES for mode in current.values())
                or row.get("conflict") or row.get("pending")):
            continue
        source = changed[0]
        target = "right" if source == "left" else "left"
        if not writable[target]:
            result["deferred"] += 1
            continue
        if not dry_run:
            backup(directory, name, target, raws[target])
            mode_writes[name] = {"side": target, "to": current[source]}
            atomic_write(directory / "state.json", encode(state))
            atomic_write(roots[target] / name, encode({**records[target], "permissionMode": current[source]}))
            del mode_writes[name]
            modes[name] = current[source]
            changes.pop(name, None)
        # A session whose metadata this run also wrote is counted once.
        if name not in touched:
            result["updated"] += 1


def default_state_dir(home):
    return home / ".local/share/claude-code-copilot/desktop-history-sync"


def discover_namespace(profile):
    root = profile / "claude-code-sessions"
    try:
        preferences = json.loads(read_bytes(profile / "config.json"))
    except FileNotFoundError:
        preferences = {}
    account, org = preferences.get("lastKnownAccountUuid"), preferences.get("lastActiveOrgUuid")
    if account is not None and org is not None:
        return validate_namespace(root / account / org)
    candidates = [
        directory for directory in root.glob("*/*")
        if valid_uuid(directory.name) and valid_uuid(directory.parent.name)
    ]
    if len(candidates) != 1:
        raise ValueError("Ambiguous Desktop identity; supply explicit --left and --right namespaces")
    return validate_namespace(candidates[0])


def discover_config(home):
    home = Path(home)
    application_data = home / "Library/Application Support"
    return {
        "left": str(discover_namespace(application_data / "Claude")),
        "right": str(discover_namespace(application_data / "Claude-3p")),
        "transcripts": str(home / ".claude/projects"),
        "state_dir": str(default_state_dir(home)),
    }


def agent_path(home):
    return home / "Library/LaunchAgents" / (LABEL + ".plist")


def install_service(config, home, runner=subprocess.run):
    sync_history(config, dry_run=True)
    directory = Path(config["state_dir"])
    private_directory(directory)
    installed = directory / "desktop-history-sync.py"
    atomic_write(installed, read_bytes(Path(__file__)))
    config_file = directory / "config.json"
    atomic_write(config_file, encode(config))
    # Unresolved, because a link such as Homebrew's /opt/homebrew/opt/python@3.12/bin/python3.12
    # outlives the versioned directory it points to, which an upgrade removes.
    python = sys.executable
    agent = agent_path(home)
    agent.parent.mkdir(parents=True, exist_ok=True)
    for log in ("sync.log", "sync.err.log"):
        fd = os.open(directory / log, os.O_CREAT | os.O_APPEND | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        os.fchmod(fd, 0o600)
        os.close(fd)
    data = {
        "Label": LABEL,
        "ProgramArguments": [python, "-B", str(installed), "--once", "--config", str(config_file)],
        "RunAtLoad": True,
        "StartInterval": INTERVAL_SECONDS,
        "ThrottleInterval": INTERVAL_SECONDS,
        "ProcessType": "Background",
        "Umask": 0o077,
        "StandardOutPath": str(directory / "sync.log"),
        "StandardErrorPath": str(directory / "sync.err.log"),
    }
    atomic_write(agent, plistlib.dumps(data))
    domain = "gui/" + str(os.getuid())
    runner(["launchctl", "bootout", domain + "/" + LABEL], capture_output=True, check=False)
    runner(["launchctl", "enable", domain + "/" + LABEL], capture_output=True, check=True)
    runner(["launchctl", "bootstrap", domain, str(agent)], capture_output=True, check=True)
    return {"installed": True, "config": str(config_file), "interval_seconds": INTERVAL_SECONDS}


def uninstall_service(home, runner=subprocess.run):
    agent = agent_path(home)
    if agent.exists():
        if plistlib.loads(read_bytes(agent)).get("Label") != LABEL:
            raise ValueError("Refusing to remove an unrelated launch agent")
        runner(
            ["launchctl", "bootout", "gui/" + str(os.getuid()) + "/" + LABEL],
            capture_output=True, check=False,
        )
        agent.unlink()
    return {"installed": False, "history_and_backups_preserved": True}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--once", action="store_true", help="Synchronize once (the default)")
    mode.add_argument("--install", action="store_true", help="Install automatic synchronization on macOS")
    mode.add_argument("--uninstall", action="store_true", help="Stop automation, preserving history and backups")
    mode.add_argument("--status", action="store_true", help="Show the last synchronization result")
    parser.add_argument("--dry-run", action="store_true", help="Preview without writing files")
    parser.add_argument("--config", type=Path, help="Read a pinned configuration")
    parser.add_argument("--left", type=Path, help="Subscription claude-code-sessions/<account>/<org>")
    parser.add_argument("--right", type=Path, help="Gateway claude-code-sessions/<account>/<org>")
    parser.add_argument("--state-dir", type=Path, help="Private baseline and backup directory")
    parser.add_argument("--transcripts", type=Path, help="Shared Claude Code projects directory")
    parser.add_argument(
        "--resolve", action="append", default=[], metavar="local_UUID=left|right",
        help="Explicitly choose one side of a conflicted session",
    )
    parser.add_argument(
        "--model-map", action="append", default=[], metavar="left|right:FROM=TO",
        help="Start new copies into that side on TO instead of FROM; saved by --install",
    )
    args = parser.parse_args(argv)
    if bool(args.left) != bool(args.right):
        parser.error("--left and --right must be supplied together")
    if args.dry_run and (args.install or args.uninstall):
        parser.error("--dry-run cannot be combined with --install or --uninstall")
    model_map = {}
    for entry in args.model_map:
        found = re.fullmatch("(left|right):(" + MODEL_ID + ")=(" + MODEL_ID + ")", entry)
        if not found:
            parser.error("--model-map takes left|right:FROM=TO, e.g. right:claude-opus-5-6=claude-opus-5-5")
        model_map.setdefault(found[1], {})[found[2]] = found[3]
    home = Path.home()
    try:
        if args.install or args.uninstall:
            if sys.platform != "darwin":
                raise ValueError("Automatic Desktop history synchronization currently supports macOS only")
        if args.uninstall:
            result = uninstall_service(home)
        else:
            config_file = args.config or default_state_dir(home) / "config.json"
            if args.left:
                config = {
                    "left": str(args.left), "right": str(args.right),
                    "state_dir": str(args.state_dir or default_state_dir(home)),
                    "transcripts": str(args.transcripts or home / ".claude/projects"),
                }
                # Choosing the namespaces again keeps the saved model map.
                if config_file.exists():
                    saved = json.loads(read_bytes(config_file))
                    if isinstance(saved, dict) and "model_map" in saved:
                        config["model_map"] = saved["model_map"]
            elif config_file.exists():
                config = json.loads(read_bytes(config_file))
            elif args.config:
                raise ValueError("Configuration file does not exist")
            else:
                config = discover_config(home)
            if args.state_dir:
                config["state_dir"] = str(args.state_dir)
            if args.transcripts:
                config["transcripts"] = str(args.transcripts)
            for side, models in model_map.items():
                config.setdefault("model_map", {}).setdefault(side, {}).update(models)
            if args.status:
                pair = [config["left"], config["right"], config["transcripts"]]
                state = load_state(Path(config["state_dir"]), pair)
                # The summary only; sessions and their approval modes have an entry each.
                result = {key: state[key] for key in ("version", "pair", "last_run_at", "last_result")
                          if key in state}
                agent = agent_path(home)
                result["installed"] = agent.is_file()
                if result["installed"]:
                    # Twelve intervals without a finished run mean the agent fails; a fresh
                    # installation hasn't missed a run yet.
                    last = max(result.get("last_run_at", 0), agent.stat().st_mtime)
                    result["stale"] = time.time() - last > STALE_AFTER_SECONDS
            elif args.install:
                result = install_service(config, home)
            else:
                resolutions = {}
                for choice in args.resolve:
                    name, side = choice.rsplit("=", 1)
                    resolutions[name + ".json"] = side
                result = sync_history(config, dry_run=args.dry_run, resolve=resolutions)
        print(json.dumps(result, sort_keys=True))
        return 0
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print("Desktop history sync failed (" + type(error).__name__ + "). "
              "Check profile paths, permissions, and state; no baseline was reset.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
