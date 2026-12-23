import contextlib
import errno
import fcntl
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
import uuid


SCRIPT = Path(__file__).with_name("desktop-history-sync.py")
spec = importlib.util.spec_from_file_location("desktop_history_sync", SCRIPT)
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class HistorySyncTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="desktop history ")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.left_profile = self.root / "Claude"
        self.right_profile = self.root / "Claude-3p"
        self.left = self.namespace(self.left_profile)
        self.right = self.namespace(self.right_profile)
        self.transcripts = self.root / "projects"
        self.transcripts.mkdir()
        self.config = {
            "left": str(self.left),
            "right": str(self.right),
            "transcripts": str(self.transcripts),
            "state_dir": str(self.root / "sync state"),
        }
        self.session = str(uuid.uuid4())
        self.record = {
            "recordKind": "ccd",
            "sessionId": "local_" + self.session,
            "cliSessionId": self.session,
            "cwd": "/example/repo",
            "title": "Original conversation",
            "model": "claude-opus-5-5",
            "createdAt": 1000,
            "lastActivityAt": 2000,
            "completedTurns": 2,
            "permissionMode": "auto",
            "remoteMcpServersConfig": [{"headers": {"Authorization": "private-key"}}],
            "pendingFirstStart": {"task": "Do not run this"},
        }
        self.transcript(self.session)

    def namespace(self, profile):
        directory = profile / "claude-code-sessions" / str(uuid.uuid4()) / str(uuid.uuid4())
        directory.mkdir(parents=True)
        (profile / "running-app.lock").touch()
        return directory

    def transcript(self, session):
        directory = self.transcripts / "-example-repo"
        directory.mkdir(exist_ok=True)
        (directory / (session + ".jsonl")).write_text('{"type":"assistant"}\n')

    def file(self, directory):
        return directory / ("local_" + self.session + ".json")

    def write(self, directory, **changes):
        record = {**self.record, **changes}
        self.file(directory).write_text(json.dumps(record))
        return record

    def set_mode(self, directory, mode):
        record = json.loads(self.file(directory).read_text())
        record["permissionMode"] = mode
        self.file(directory).write_text(json.dumps(record))

    def modes(self):
        return [json.loads(self.file(directory).read_text())["permissionMode"]
                for directory in (self.left, self.right)]

    def save_as_version_1(self):
        # Version 1 kept only these, with fingerprints that also covered the model.
        state_file = self.root / "sync state" / "state.json"
        state = json.loads(state_file.read_text())
        state_file.write_text(json.dumps({"version": 1, "pair": state["pair"], "sessions": state["sessions"]}))

    def interrupt(self, failing):
        # Runs the sync and stops it at the first file write that failing(file) picks.
        atomic_write = sync.atomic_write

        def write(file, raw):
            if failing(file):
                raise OSError("Interrupted")
            atomic_write(file, raw)

        with mock.patch.object(sync, "atomic_write", side_effect=write):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)

    def interrupt_after_mode_write(self, mode):
        # Stops the sync once it has set Gateway's mode to mode, before it saves the state.
        self.interrupt(lambda file: file.name == "state.json" and self.modes()[1] == mode)

    def fail_rename_into(self, directory):
        # Runs the sync with the rename that would publish the session into directory failing.
        replace = sync.os.replace

        def fail_publication(staged, destination):
            if Path(destination) == self.file(directory):
                raise OSError(errno.ENOSPC, "Disk full")
            replace(staged, destination)

        with mock.patch.object(sync.os, "replace", side_effect=fail_publication):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)

    def stop_after_removing_staged(self, directory):
        # Runs the sync and stops it right after it removes the staged files in directory.
        sync_directory = sync.sync_directory

        def stop(folder):
            sync_directory(folder)
            if Path(folder) == directory and not list(directory.glob(".history-sync-*.pending")):
                raise OSError("Interrupted after removing the staged file")

        with mock.patch.object(sync, "sync_directory", side_effect=stop):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)

    @contextlib.contextmanager
    def active(self, profile):
        with (profile / "running-app.lock").open("rb") as file:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield

    def test_copies_in_both_directions_without_credentials_or_pending_work(self):
        for source, target in [(self.left, self.right), (self.right, self.left)]:
            with self.subTest(source=source):
                self.write(source)
                result = sync.sync_history(self.config)
                copied = json.loads(self.file(target).read_text())
                self.assertEqual(copied["cliSessionId"], self.session)
                self.assertEqual(copied["title"], "Original conversation")
                self.assertEqual(copied["permissionMode"], "auto")
                self.assertNotIn("remoteMcpServersConfig", copied)
                self.assertNotIn("pendingFirstStart", copied)
                self.assertEqual(result["copied"], 1)
                self.assertEqual(self.file(target).stat().st_mode & 0o777, 0o600)
                self.file(source).unlink()
                self.file(target).unlink()
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)

    def test_updates_round_trip_preserving_destination_settings_and_backups(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="Updated on subscription", lastActivityAt=3000)
        target = json.loads(self.file(self.right).read_text())
        target["permissionMode"] = "plan"
        target["remoteMcpServersConfig"] = [{"name": "gateway-only"}]
        self.file(self.right).write_text(json.dumps(target))
        result = sync.sync_history(self.config)
        updated = json.loads(self.file(self.right).read_text())
        self.assertEqual(updated["title"], "Updated on subscription")
        self.assertEqual(updated["permissionMode"], "plan")
        self.assertEqual(updated["remoteMcpServersConfig"], [{"name": "gateway-only"}])
        # The title went to Gateway and Gateway's new approval mode came back: one session updated.
        self.assertEqual(result["updated"], 1)
        self.assertTrue(list((self.root / "sync state/backups").rglob("*.json")))
        updated.update(title="Updated on Gateway", lastActivityAt=4000)
        self.file(self.right).write_text(json.dumps(updated))
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.left).read_text())["title"], "Updated on Gateway")
        # The approval mode chosen on Gateway follows the session back.
        self.assertEqual(json.loads(self.file(self.left).read_text())["permissionMode"], "plan")

    def test_approval_mode_follows_the_session_except_bypass_permissions(self):
        self.write(self.left)
        sync.sync_history(self.config)
        # (side changed, mode set there, expected mode on the other side afterwards)
        for side, other, mode, expected in [
            (self.right, self.left, "acceptEdits", "acceptEdits"),
            (self.left, self.right, "bypassPermissions", "acceptEdits"),
            (self.right, self.left, "plan", "bypassPermissions"),
        ]:
            with self.subTest(mode=mode):
                record = json.loads(self.file(side).read_text())
                record["permissionMode"] = mode
                self.file(side).write_text(json.dumps(record))
                self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
                self.assertEqual(json.loads(self.file(other).read_text())["permissionMode"], expected)
                self.assertEqual(json.loads(self.file(side).read_text())["permissionMode"], mode)
        self.file(self.left).unlink()
        self.file(self.right).unlink()
        self.session = str(uuid.uuid4())
        self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
        self.transcript(self.session)
        self.write(self.left, permissionMode="bypassPermissions")
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "default")
        # The baseline that copy saved must be one the next run can load.
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["bypassPermissions", "default"])

    def test_each_profile_keeps_its_own_model_after_the_first_copy(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, model="claude-opus-5-6", title="Renamed", lastActivityAt=3000)
        sync.sync_history(self.config)
        copied = json.loads(self.file(self.right).read_text())
        self.assertEqual(copied["title"], "Renamed")
        self.assertEqual(copied["model"], "claude-opus-5-5")

    def test_baselines_from_the_version_that_synced_models_do_not_cause_conflicts(self):
        # Earlier versions included the model in each session's fingerprint.
        with mock.patch.object(sync, "FIELDS", sync.FIELDS | {"model"}):
            self.write(self.left)
            sync.sync_history(self.config)
        self.save_as_version_1()
        self.write(self.left, title="Changed before the upgrade ran", lastActivityAt=3000)
        result = sync.sync_history(self.config)
        self.assertEqual(result["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Changed before the upgrade ran")
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
        # Older copies accept only the versions they know, so they stop instead of misreading these baselines.
        self.assertEqual(json.loads((self.root / "sync state" / "state.json").read_text())["version"], 3)

    def test_a_version_2_state_keeps_its_baselines_and_is_saved_as_version_3(self):
        self.write(self.left, permissionMode="plan")
        sync.sync_history(self.config)
        # As 1.1.0 and 1.1.1 save it.
        state_file = self.root / "sync state" / "state.json"
        state_file.write_text(json.dumps({**json.loads(state_file.read_text()), "version": 2}))
        # Only the baselines tell these one-sided changes from a conflict and a hold.
        self.set_mode(self.right, "auto")
        self.write(self.left, permissionMode="plan", title="Renamed")
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
        self.assertEqual(self.modes(), ["auto", "auto"])
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Renamed")
        self.assertEqual(json.loads(state_file.read_text())["version"], 3)

    def test_a_1_1_1_copy_stops_on_this_versions_state(self):
        # 1.1.1 accepts version 2, but would recover first copies without this version's checks.
        try:
            found = subprocess.run(["git", "-C", str(SCRIPT.parent.parent), "show",
                                    "v1.1.1:scripts/desktop-history-sync.py"], capture_output=True)
            problem = (found.stderr.decode(errors="replace").strip() or "git failed") if found.returncode else None
        except OSError as error:
            found, problem = None, str(error)
        if problem is not None:
            reason = "1.1.1's script isn't available from git here: " + problem
            # CI sets this where its checkout has the tags, so that the test can't pass by skipping.
            if os.environ.get("HISTORY_SYNC_TEST_NEEDS_GIT"):
                self.fail(reason)
            self.skipTest(reason)
        script = self.root / "desktop-history-sync-1.1.1.py"
        script.write_bytes(found.stdout)
        spec = importlib.util.spec_from_file_location("desktop_history_sync_1_1_1", script)
        old = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(old)
        self.write(self.left)
        sync.sync_history(self.config)
        state_dir = self.root / "sync state"
        pair = json.loads((state_dir / "state.json").read_text())["pair"]
        with self.assertRaisesRegex(ValueError, "Invalid sync state"):
            old.load_state(state_dir, pair)

    def test_a_publication_interrupted_before_the_update_finishes_without_conflict(self):
        atomic_write = sync.atomic_write

        def fail_final_state(file, raw):
            if file.name == "state.json" and self.file(self.right).exists():
                raise OSError("Interrupted after publication")
            atomic_write(file, raw)

        # Its unfinished publication saved a fingerprint that also covered the model.
        with mock.patch.object(sync, "FIELDS", sync.FIELDS | {"model"}):
            self.write(self.left)
            with mock.patch.object(sync, "atomic_write", side_effect=fail_final_state):
                with self.assertRaises(OSError):
                    sync.sync_history(self.config)
        self.save_as_version_1()
        self.write(self.left, title="Changed before the upgrade ran", lastActivityAt=3000)
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Changed before the upgrade ran")

    def test_a_side_unreadable_in_the_first_run_after_the_update_keeps_its_baseline(self):
        with mock.patch.object(sync, "FIELDS", sync.FIELDS | {"model"}):
            self.write(self.left)
            sync.sync_history(self.config)
        self.save_as_version_1()
        # For example, Desktop was writing Gateway's record during that run.
        saved = self.file(self.right).read_bytes()
        self.file(self.right).write_text("{broken")
        sync.sync_history(self.config)
        self.file(self.right).write_bytes(saved)
        self.write(self.left, title="Changed after the update", lastActivityAt=3000)
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Changed after the update")

    def test_new_copies_map_models_the_destination_lacks(self):
        config = {**self.config, "model_map": {"right": {"claude-opus-5-6": "claude-opus-5-5"}}}
        self.write(self.left, model="claude-opus-5-6")
        sync.sync_history(config)
        self.assertEqual(json.loads(self.file(self.right).read_text())["model"], "claude-opus-5-5")
        self.session = str(uuid.uuid4())
        self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
        self.transcript(self.session)
        self.write(self.right, model="claude-opus-5-6")
        sync.sync_history(config)
        # The map applies only to copies made into the side it names.
        self.assertEqual(json.loads(self.file(self.left).read_text())["model"], "claude-opus-5-6")
        for bad in [{"middle": {}}, {"right": {"claude-opus-5-6": 5}}, {"right": []}]:
            with self.subTest(model_map=bad), self.assertRaises(ValueError):
                sync.sync_history({**self.config, "model_map": bad})

    def test_approval_mode_changed_on_both_sides_is_left_alone(self):
        self.write(self.left)
        sync.sync_history(self.config)
        for directory, mode in [(self.left, "plan"), (self.right, "acceptEdits")]:
            record = json.loads(self.file(directory).read_text())
            record["permissionMode"] = mode
            self.file(directory).write_text(json.dumps(record))
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.left).read_text())["permissionMode"], "plan")
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "acceptEdits")

    def test_approval_mode_waits_while_the_destination_is_open(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, permissionMode="plan")
        with self.active(self.right_profile):
            self.assertEqual(sync.sync_history(self.config)["deferred"], 1)
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "auto")
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "plan")

    def test_copies_made_in_manual_mode_by_earlier_versions_take_the_sessions_own_mode(self):
        # Earlier versions started every copy in Manual mode and kept no mode baseline.
        self.write(self.left)
        sync.sync_history(self.config)
        state_file = self.root / "sync state" / "state.json"
        state = json.loads(state_file.read_text())
        state.pop("modes", None)
        state_file.write_text(json.dumps(state))
        record = json.loads(self.file(self.right).read_text())
        record["permissionMode"] = "default"
        self.file(self.right).write_text(json.dumps(record))
        result = sync.sync_history(self.config)
        self.assertEqual(result["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "auto")
        self.assertEqual(json.loads(self.file(self.left).read_text())["permissionMode"], "auto")

    def test_a_mode_changed_on_both_sides_waits_until_both_agree(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        self.set_mode(self.left, "auto")
        self.set_mode(self.right, "plan")
        sync.sync_history(self.config)
        # Setting Gateway back to Manual must not let subscription's earlier Auto win.
        self.set_mode(self.right, "default")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["auto", "default"])
        # Once both sides agree, a change on one side follows the session again, both ways.
        self.set_mode(self.right, "auto")
        sync.sync_history(self.config)
        self.set_mode(self.right, "plan")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["plan", "plan"])
        self.set_mode(self.left, "acceptEdits")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["acceptEdits", "acceptEdits"])

    def test_modes_set_separately_before_this_version_wait_until_both_agree(self):
        self.write(self.left)
        sync.sync_history(self.config)
        # Earlier versions kept each profile's own mode and no mode baseline.
        state_file = self.root / "sync state" / "state.json"
        state = json.loads(state_file.read_text())
        state.pop("modes", None)
        state.pop("mode_changes", None)
        state_file.write_text(json.dumps(state))
        self.set_mode(self.right, "plan")
        sync.sync_history(self.config)
        self.set_mode(self.right, "default")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["auto", "default"])

    def test_leaving_bypass_permissions_for_manual_is_not_overwritten(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        # Subscription goes to bypassPermissions, Gateway to Auto, then subscription back to Manual.
        for directory, mode in [(self.left, "bypassPermissions"), (self.right, "auto"), (self.left, "default")]:
            self.set_mode(directory, mode)
            sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["default", "auto"])
        # Once both agree, leaving bypassPermissions for another mode carries that mode over.
        self.set_mode(self.right, "default")
        sync.sync_history(self.config)
        for mode in ("bypassPermissions", "plan"):
            self.set_mode(self.left, mode)
            sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["plan", "plan"])

    def test_mode_changes_during_a_metadata_conflict_are_remembered(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        self.write(self.left, permissionMode="default", title="Left edit", lastActivityAt=3000)
        self.write(self.right, permissionMode="default", title="Right edit", lastActivityAt=3000)
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 1)
        # While the conflict waits, Gateway switches to Plan, and subscription to Auto and back.
        for directory, mode in [(self.right, "plan"), (self.left, "auto"), (self.left, "default")]:
            self.set_mode(directory, mode)
            sync.sync_history(self.config)
        sync.sync_history(self.config, resolve={self.file(self.left).name: "left"})
        self.assertEqual(self.modes(), ["default", "plan"])

    def test_dry_run_counts_what_a_real_run_does_when_a_conflict_appears(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        # A new metadata conflict, and an approval mode changed on one side only.
        self.write(self.left, permissionMode="auto", title="Left edit", lastActivityAt=3000)
        self.write(self.right, permissionMode="default", title="Right edit", lastActivityAt=3000)
        directory = self.root / "sync state"
        before = (directory / "state.json").read_bytes()
        preview = sync.sync_history(self.config, dry_run=True)
        self.assertEqual((directory / "state.json").read_bytes(), before)
        self.assertEqual(list(directory.rglob("*conflict*.json")), [])
        self.assertEqual(sync.sync_history(self.config), preview)
        self.assertEqual((preview["conflicts"], preview["updated"]), (1, 0))

    def test_a_malformed_approval_mode_is_left_alone(self):
        self.write(self.left)
        sync.sync_history(self.config)
        # Desktop writes strings; a list or an object must not stop the sync.
        self.set_mode(self.left, {"mode": "plan"})
        synced = self.session
        self.session = str(uuid.uuid4())
        self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
        self.transcript(self.session)
        self.write(self.left, permissionMode=["plan"])
        self.assertEqual(sync.sync_history(self.config)["copied"], 1)
        self.assertEqual(json.loads(self.file(self.right).read_text())["permissionMode"], "default")
        # The baseline that copy saved must be one the next run can load.
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), [["plan"], "default"])
        self.session = synced
        self.assertEqual(self.modes(), [{"mode": "plan"}, "auto"])

    def test_approval_mode_is_not_written_into_sessions_the_sync_skips(self):
        self.write(self.left)
        missing = self.session
        self.session = str(uuid.uuid4())
        self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
        self.transcript(self.session)
        self.write(self.left)
        sync.sync_history(self.config)
        # One session's records became remote, and the other's transcript was deleted.
        for directory in (self.left, self.right):
            record = json.loads(self.file(directory).read_text())
            self.file(directory).write_text(json.dumps({**record, "sshHost": "example.invalid"}))
        self.set_mode(self.left, "plan")
        remote, self.session = self.session, missing
        (self.transcripts / "-example-repo" / (self.session + ".jsonl")).unlink()
        self.set_mode(self.left, "plan")
        result = sync.sync_history(self.config)
        self.assertEqual((result["updated"], result["skipped"]), (0, 4))
        for session in (missing, remote):
            self.session = session
            self.assertEqual(self.modes(), ["plan", "auto"])

    def test_a_title_and_mode_changed_together_both_reach_the_other_side(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="Renamed", lastActivityAt=3000, permissionMode="plan")
        sync.sync_history(self.config)
        copied = json.loads(self.file(self.right).read_text())
        self.assertEqual((copied["title"], copied["permissionMode"]), ("Renamed", "plan"))

    def test_approval_mode_write_backs_up_the_target_and_changes_only_its_mode(self):
        self.write(self.left)
        sync.sync_history(self.config)
        target = self.file(self.right).read_bytes()
        self.set_mode(self.left, "plan")
        files = [self.file(self.left), self.file(self.right), self.root / "sync state" / "state.json"]
        before = [file.read_bytes() for file in files]
        backups = self.root / "sync state" / "backups"
        self.assertEqual(sync.sync_history(self.config, dry_run=True)["updated"], 1)
        self.assertEqual([file.read_bytes() for file in files], before)
        self.assertEqual(list(backups.rglob("*.json")), [])
        sync.sync_history(self.config)
        self.assertEqual([backup.read_bytes() for backup in backups.rglob("*.json")], [target])
        # Only the mode changes; the source's own settings, such as its MCP servers, stay there.
        self.assertEqual(json.loads(self.file(self.right).read_text()),
                         {**json.loads(target), "permissionMode": "plan"})

    def test_an_interrupted_first_copy_sets_the_baseline_only_while_the_copy_still_shows(self):
        # (side the user changes after the interrupted copy, the mode chosen there, both modes afterwards)
        for directory, mode, expected in [
            # Gateway set to Manual no longer shows the copy's mode, and the sync can't tell that from
            # a record restored there, so both wait until they agree.
            (self.right, "default", ["auto", "default"]),
            # Gateway still shows the copy, so subscription set to Plan follows the session.
            (self.left, "plan", ["plan", "plan"]),
        ]:
            with self.subTest(mode=mode):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                self.write(self.left)
                # The run stops once it has published the copy, in Auto, before its final save.
                self.interrupt(lambda file: file.name == "state.json" and self.file(self.right).exists())
                self.assertEqual(self.modes(), ["auto", "auto"])
                self.set_mode(directory, mode)
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual(self.modes(), expected)

    def test_an_interrupted_first_copy_whose_mode_changed_still_takes_a_later_rename(self):
        self.write(self.left)
        # The run stops once it has published the copy, in Auto, before its final save.
        self.interrupt(lambda file: file.name == "state.json" and self.file(self.right).exists())
        # Gateway is set to Manual, which keeps the copy's metadata, and subscription is renamed.
        self.set_mode(self.right, "default")
        self.write(self.left, title="Renamed")
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Renamed")
        self.assertEqual(self.modes(), ["auto", "default"])

    def test_an_interrupted_first_copy_is_adopted_only_from_the_file_it_published(self):
        # (what happens on the other side after the run that published the copy, in Plan, stopped
        # before its final save, and that side's mode once the session is then set to Auto)
        rows = [
            # Nothing, so Plan is the baseline, and the session's Auto is carried over.
            ("published", "auto"),
            # The record is restored from a backup, with the same metadata and mode, as a new file.
            ("restored", "plan"),
            # The folder is replaced by another one holding the same files, as a restore that moves
            # them back might do.
            ("folder replaced", "plan"),
        ]
        for start, (after, expected) in [(start, row) for start in ("left", "right") for row in rows]:
            with self.subTest(start=start, after=after):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode="plan")
                self.interrupt(lambda file: file.name == "state.json" and self.file(target).exists())
                if after == "restored":
                    restored = target / ".restored"
                    restored.write_bytes(self.file(target).read_bytes())
                    os.replace(restored, self.file(target))
                elif after == "folder replaced":
                    previous = target.with_name(target.name + ".previous")
                    os.rename(target, previous)
                    target.mkdir()
                    for entry in previous.iterdir():
                        os.rename(entry, target / entry.name)
                    previous.rmdir()
                self.set_mode(source, "auto")
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual(json.loads(self.file(source).read_text())["permissionMode"], "auto")
                self.assertEqual(json.loads(self.file(target).read_text())["permissionMode"], expected)

    def test_a_published_copy_whose_record_is_deleted_during_the_check_is_not_adopted(self):
        self.write(self.left)
        self.interrupt(lambda file: file.name == "state.json" and self.file(self.right).exists())
        snapshot = sync.snapshot

        def snapshot_then_delete(directory, transcripts, index):
            # Gateway's record is read, then deleted before recovery checks its inode.
            found = snapshot(directory, transcripts, index)
            if directory == self.right:
                self.file(self.right).unlink()
            return found

        with mock.patch.object(sync, "snapshot", side_effect=snapshot_then_delete):
            sync.sync_history(self.config)
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_an_interrupted_first_copy_recorded_without_inodes_is_held_until_both_agree(self):
        state_file = self.root / "sync state" / "state.json"
        for start, agreed in [(start, agreed) for start in ("left", "right") for agreed in (False, True)]:
            with self.subTest(start=start, agreed=agreed):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode="plan")
                self.interrupt(lambda file: file.name == "state.json" and self.file(target).exists())
                # As 1.1.1 recorded it, the pending copy has no inodes, so its publication can't be
                # told from a restore.
                state = json.loads(state_file.read_text())
                for key in ("staged_inode", "folder_inode"):
                    state["sessions"][self.file(source).name]["pending"].pop(key, None)
                state_file.write_text(json.dumps(state))
                if agreed:
                    # Both sides show the copy's Plan, so the hold ends in the next run.
                    sync.sync_history(self.config)
                self.set_mode(source, "auto")
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual(json.loads(self.file(target).read_text())["permissionMode"],
                                 "auto" if agreed else "plan")

    def test_an_interrupted_first_copy_keeps_a_mode_it_cannot_carry_marked_as_changed(self):
        for start in ("bypassPermissions", "dontAsk", ["plan"]):
            with self.subTest(start=start):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                # The copy starts in Manual, and the run stops before its final save.
                self.write(self.left, permissionMode=start)
                self.interrupt(lambda file: file.name == "state.json" and self.file(self.right).exists())
                self.assertEqual(self.modes(), [start, "default"])
                # Both sides then change: subscription to Manual, which must not be raised, and Gateway to Auto.
                self.set_mode(self.left, "default")
                self.set_mode(self.right, "auto")
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual(self.modes(), ["default", "auto"])

    def test_a_mode_write_interrupted_before_the_state_is_saved_is_not_made_again(self):
        state_file = self.root / "sync state" / "state.json"
        # (modes the user sets next, both modes after the next run)
        for changes, expected in [
            # Nothing changed, so the write is finished and its entry cleared.
            ([], ["auto", "auto"]),
            # Gateway set back to Manual on purpose stays in Manual.
            ([(self.right, "default")], ["auto", "default"]),
            # A later change on subscription still follows the session.
            ([(self.left, "plan")], ["plan", "plan"]),
            # Gateway set to another mode, and subscription back to Manual: both stay.
            ([(self.right, "acceptEdits"), (self.left, "default")], ["default", "acceptEdits"]),
        ]:
            with self.subTest(then=[mode for _, mode in changes]):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                self.write(self.left, permissionMode="default")
                sync.sync_history(self.config)
                self.set_mode(self.left, "auto")
                self.interrupt_after_mode_write("auto")
                self.assertEqual(self.modes(), ["auto", "auto"])
                for directory, mode in changes:
                    self.set_mode(directory, mode)
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual(self.modes(), expected)
                self.assertEqual(json.loads(state_file.read_text())["pending_modes"], {})

    def test_a_mode_write_interrupted_before_it_is_made_is_retried_or_left_alone(self):
        state_file = self.root / "sync state" / "state.json"
        # (where the run stops, the mode the user then sets in Gateway, Gateway's mode after the next run)
        for stage, chosen, expected in [
            # Before it records the write, so the next run makes it.
            ("state", None, "auto"),
            # After it records the write, so Gateway's Manual could also be the user's choice
            # since then: both modes stay until they agree.
            ("record", None, "default"),
            # And so does another mode the user sets in Gateway.
            ("record", "plan", "plan"),
        ]:
            with self.subTest(stage=stage, chosen=chosen):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                self.write(self.left, permissionMode="default")
                sync.sync_history(self.config)
                self.set_mode(self.left, "auto")
                failing = state_file if stage == "state" else self.file(self.right)
                self.interrupt(lambda file: file == failing)
                self.assertEqual(self.modes(), ["auto", "default"])
                if chosen:
                    self.set_mode(self.right, chosen)
                sync.sync_history(self.config)
                self.assertEqual(self.modes(), ["auto", expected])
                self.assertEqual(json.loads(state_file.read_text())["pending_modes"], {})

    def test_an_interrupted_mode_write_waits_while_a_record_cannot_be_read(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        self.set_mode(self.left, "auto")
        self.interrupt_after_mode_write("auto")
        # For one run Gateway's record can't be read, for example while Desktop writes it;
        # then the user sets Gateway back to Manual.
        saved = self.file(self.right).read_bytes()
        self.file(self.right).write_text("{broken")
        sync.sync_history(self.config)
        self.file(self.right).write_bytes(saved)
        self.set_mode(self.right, "default")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["auto", "default"])

    def test_a_mode_write_recorded_before_a_1_1_0_copy_ran_is_ignored(self):
        state_file = self.root / "sync state" / "state.json"
        # (the sides 1.1.0 last left as changed, subscription's mode, both modes afterwards)
        for changed, subscription, expected in [
            # 1.1.0 hasn't run since the user set Gateway to Manual, which follows the session.
            (None, "auto", ["default", "default"]),
            # It ran, but couldn't write to subscription, which was open.
            (["right"], "auto", ["default", "default"]),
            # The user also set subscription to Plan, so it found both sides changed.
            (["left", "right"], "plan", ["plan", "default"]),
        ]:
            with self.subTest(changed=changed):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                self.write(self.left)
                sync.sync_history(self.config)
                # Subscription goes to Manual, and the run stops after setting Gateway to Manual too.
                self.set_mode(self.left, "default")
                self.interrupt_after_mode_write("default")
                # A 1.1.0 copy, which keeps the entry without reading it, then found both in Manual,
                # and carried subscription's return to Auto over to Gateway. Then the user set
                # Gateway to Manual, and this version runs next.
                self.set_mode(self.left, subscription)
                self.set_mode(self.right, "default")
                state = json.loads(state_file.read_text())
                name = self.file(self.left).name
                state["modes"][name] = "auto"
                del state["mode_changes"][name]
                if changed:
                    state["mode_changes"][name] = changed
                state_file.write_text(json.dumps(state))
                sync.sync_history(self.config)
                self.assertEqual(self.modes(), expected)
                self.assertEqual(json.loads(state_file.read_text())["pending_modes"], {})

    def test_a_pending_mode_write_is_dropped_with_its_excluded_session(self):
        self.write(self.left, permissionMode="default")
        sync.sync_history(self.config)
        self.set_mode(self.left, "auto")
        self.interrupt_after_mode_write("auto")
        # Deleted in Gateway mode, the session is no longer synchronized.
        self.file(self.right).unlink()
        sync.sync_history(self.config)
        self.assertEqual(json.loads((self.root / "sync state" / "state.json").read_text())["pending_modes"], {})

    def test_preserves_nested_sessions_forks_and_delivered_communications(self):
        child, grandchild, fork, earlier = [str(uuid.uuid4()) for _ in range(4)]
        message = str(uuid.uuid4())
        note = {
            "at": 2000, "batch": 1, "messageUuid": message,
            "report": "finished", "sessionId": "local_" + child, "title": "Child",
            "userFork": False,
        }
        receipt = {
            "messageId": str(uuid.uuid4()), "toolUseId": "toolu_example",
            "targetSessionId": "local_" + child, "sentAt": 1000,
            "delivery": "delivered", "deliveredAt": 1500, "readAt": 1600,
        }
        records = {
            self.session: {
                **self.record, "sideSessionNotes": [note], "peerReceipts": [receipt],
                "priorCliSessionIds": [earlier], "peerMessaged": True,
                "queuedSideSessionNotes": [{"body": "Do not replay this"}],
            },
        }
        for session, parent, depth in [(child, self.session, 1), (grandchild, child, 2)]:
            records[session] = {
                **self.record, "sessionId": "local_" + session, "cliSessionId": session,
                "spawnedFrom": {
                    "sessionId": "local_" + parent, "sideSession": True,
                    "taskId": "task_example", "name": "child", "title": "Child",
                },
                "startChain": {"firstSessionId": "local_" + self.session, "depth": depth},
                "lastTurnReport": "Completed child work",
            }
        records[fork] = {
            **self.record, "sessionId": "local_" + fork, "cliSessionId": fork,
            "forkedFromSessionId": "local_" + child, "forkedAtMessageUuid": message,
            "lineageDetached": False,
            "spawnedFrom": {
                "sessionId": "local_" + child, "title": "Fork", "name": "fork",
                "taskId": "task_fork", "sideSession": False, "sharedCheckout": True,
                "userFork": True, "wakeParent": False, "handOff": False,
            },
        }
        for session, record in records.items():
            self.transcript(session)
            (self.left / (record["sessionId"] + ".json")).write_text(json.dumps(record))
        self.transcript(earlier)
        before = {p: p.read_bytes() for p in self.transcripts.rglob("*.jsonl")}
        sync.sync_history(self.config)
        for record in records.values():
            copied = json.loads((self.right / (record["sessionId"] + ".json")).read_text())
            for key in ("spawnedFrom", "startChain", "lastTurnReport", "sideSessionNotes",
                        "peerReceipts", "priorCliSessionIds", "peerMessaged",
                        "forkedFromSessionId", "forkedAtMessageUuid", "lineageDetached"):
                if key in record:
                    self.assertEqual(copied.get(key), record[key], key)
            self.assertNotIn("queuedSideSessionNotes", copied)
        root = json.loads(self.file(self.right).read_text())
        root["sideSessionNotes"].append({**note, "messageUuid": str(uuid.uuid4()), "at": 3000})
        self.file(self.right).write_text(json.dumps(root))
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.left).read_text())["sideSessionNotes"],
                         root["sideSessionNotes"])
        self.assertEqual({p: p.read_bytes() for p in before}, before)

    def test_restores_history_links_to_existing_mirrors_without_copying_nested_settings(self):
        self.write(self.left)
        sync.sync_history(self.config)
        parent, previous = "local_" + str(uuid.uuid4()), str(uuid.uuid4())
        links = {
            "spawnedFrom": {"sessionId": parent, "sideSession": True},
            "startChain": {"firstSessionId": parent, "depth": 1},
            "spawnSeed": {"worktreeHookBased": False},
            "folderPlace": {
                "cwd": "/example/repo", "realPath": "/example/repo",
                "origin": {"cwd": "/example", "realPath": "/example"},
            },
            "rewindEdges": [{
                "at": 2000, "child": self.session, "cwd": "/example/repo",
                "forkPoint": str(uuid.uuid4()), "id": str(uuid.uuid4()), "parent": previous,
            }],
            "clearHistory": {
                "current": {"byRewind": True, "clearedAt": 2000, "id": self.session, "parent": previous},
                "left": [{"boxAfterAnswer": False, "cliSessionId": previous,
                          "folder": "/example/repo", "id": previous}],
            },
        }
        self.write(self.left, **{
            **links,
            "spawnedFrom": {**links["spawnedFrom"], "credentials": {"token": "private"}},
            "spawnSeed": {**links["spawnSeed"], "task": "Do not run"},
            "clearHistory": {**links["clearHistory"], "pendingFirstStart": {"task": "Do not run"}},
        })
        target = json.loads(self.file(self.right).read_text())
        target["permissionMode"] = "plan"
        self.file(self.right).write_text(json.dumps(target))
        sync.sync_history(self.config)
        copied = json.loads(self.file(self.right).read_text())
        for key, value in links.items():
            self.assertEqual(copied.get(key), value, key)
        self.assertEqual(copied["permissionMode"], "plan")

    def test_preserves_git_pr_status_without_transferring_automatic_fix_permissions(self):
        pr = {
            "provider": "github", "host": "github.com", "repo": "example/repo",
            "prNumber": 42, "branch": "feature", "baseRef": "main",
            "url": "https://github.com/example/repo/pull/42", "state": "open", "own": True,
        }
        branches = {"workedBranches": ["feature"], "writtenBranches": ["/example/repo\0feature"]}
        self.write(self.left, prs=[{
            **pr, "autoFix": True, "autoFixBase": "source-only",
            "credentials": {"token": "private"},
        }], gitAnchors=[{"gitRoot": "/example/repo", "trustedAt": 1000}], **branches)
        sync.sync_history(self.config)
        copied = json.loads(self.file(self.right).read_text())
        self.assertEqual(copied.get("prs"), [pr])
        for key, value in branches.items():
            self.assertEqual(copied.get(key), value)
        self.assertNotIn("gitAnchors", copied)
        copied["prs"][0].update(autoFix=True, autoFixBase="gateway-only")
        self.file(self.right).write_text(json.dumps(copied))
        self.write(self.left, title="Source update", prs=[{**pr, "autoFix": False}], **branches)
        sync.sync_history(self.config)
        copied = json.loads(self.file(self.right).read_text())
        self.assertTrue(copied["prs"][0]["autoFix"])
        self.assertEqual(copied["prs"][0]["autoFixBase"], "gateway-only")
        copied["prs"][0].update(state="merged", mergedSeenAt=3000)
        self.file(self.right).write_text(json.dumps(copied))
        sync.sync_history(self.config)
        restored = json.loads(self.file(self.left).read_text())
        self.assertEqual(restored["prs"][0]["state"], "merged")
        self.assertEqual(restored["prs"][0]["mergedSeenAt"], 3000)
        self.assertFalse(restored["prs"][0]["autoFix"])
        self.assertNotIn("autoFixBase", restored["prs"][0])

    def test_skips_malformed_structural_history_instead_of_publishing_it(self):
        for field, value in [
            ("spawnedFrom", "not an object"), ("sideSessionNotes", [False]),
            ("peerReceipts", [{"messageId": {"credentials": "private"}}]),
        ]:
            with self.subTest(field=field):
                self.write(self.left, **{field: value})
                sync.sync_history(self.config)
                self.assertFalse(self.file(self.right).exists())

    def test_unchanged_run_does_not_rewrite_metadata_or_transcripts(self):
        self.write(self.left)
        before = (self.transcripts / "-example-repo" / (self.session + ".jsonl")).read_bytes()
        sync.sync_history(self.config)
        modified = self.file(self.right).stat().st_mtime_ns
        result = sync.sync_history(self.config)
        self.assertEqual(result["copied"] + result["updated"] + result["conflicts"], 0)
        self.assertEqual(self.file(self.right).stat().st_mtime_ns, modified)
        self.assertEqual((self.transcripts / "-example-repo" / (self.session + ".jsonl")).read_bytes(), before)

    def test_both_side_edits_are_backed_up_and_neither_is_overwritten(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="Subscription edit")
        self.write(self.right, title="Gateway edit")
        before = [self.file(d).read_bytes() for d in [self.left, self.right]]
        result = sync.sync_history(self.config)
        self.assertEqual(result["conflicts"], 1)
        self.assertEqual([self.file(d).read_bytes() for d in [self.left, self.right]], before)
        backups = list((self.root / "sync state/backups").rglob("*.json"))
        self.assertGreaterEqual(len(backups), 2)
        count = len(backups)
        sync.sync_history(self.config)
        self.assertEqual(len(list((self.root / "sync state/backups").rglob("*.json"))), count)

    def test_initial_collision_is_not_resolved_by_timestamp(self):
        self.write(self.left, title="Left", lastActivityAt=9999)
        self.write(self.right, title="Right", lastActivityAt=1)
        result = sync.sync_history(self.config)
        self.assertEqual(result["conflicts"], 1)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Right")

    def test_missing_previously_mirrored_record_is_not_resurrected(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.file(self.right).unlink()
        sync.sync_history(self.config)
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())
        self.assertTrue(self.file(self.left).exists())

    def test_deletion_markers_prevent_importing_old_sessions(self):
        self.write(self.left)
        (self.right / ("deleted_" + self.session)).touch()
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_does_not_write_to_active_destination_but_can_read_active_source(self):
        self.write(self.left)
        with self.active(self.right_profile):
            result = sync.sync_history(self.config)
            self.assertFalse(self.file(self.right).exists())
            self.assertGreater(result["deferred"], 0)
        with self.active(self.left_profile):
            result = sync.sync_history(self.config)
            self.assertEqual(result["copied"], 1)

    def test_source_edit_is_not_acknowledged_until_destination_is_writable(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="New title")
        with self.active(self.right_profile):
            sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Original conversation")
        sync.sync_history(self.config)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "New title")

    def test_concurrent_run_defers_without_writing(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="Edited during another run")
        directory = self.root / "sync state"
        before = {p: p.read_bytes() for p in [*directory.rglob("*"), *self.right.iterdir()]
                  if p.is_file()}
        with (directory / "sync.lock").open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = sync.sync_history(self.config)
        self.assertEqual(result, dict(copied=0, updated=0, conflicts=0, deferred=1, skipped=0))
        after = {p: p.read_bytes() for p in [*directory.rglob("*"), *self.right.iterdir()]
                 if p.is_file()}
        self.assertEqual(after, before)

    def test_dry_run_has_no_writes(self):
        self.write(self.left)
        result = sync.sync_history(self.config, dry_run=True)
        self.assertEqual(result["copied"], 1)
        self.assertFalse(self.file(self.right).exists())
        self.assertFalse((self.root / "sync state").exists())

    def test_finds_transcripts_saved_under_a_resolved_or_former_folder(self):
        # Claude Code saves a transcript under the folder's resolved path, while
        # Desktop records the path the folder was opened by.
        real = self.root / "dev" / "repo"
        real.mkdir(parents=True)
        linked = self.root / "Documents" / "repo"
        linked.parent.mkdir()
        linked.symlink_to(real)
        gone = self.root / "Documents" / "deleted-repo"
        for cwd, saved_under in [(linked, real), (gone, self.root / "dev" / "deleted-repo")]:
            with self.subTest(cwd=cwd):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session, cwd=str(cwd))
                directory = self.transcripts / sync.project_folder(os.path.realpath(saved_under))
                directory.mkdir(exist_ok=True)
                (directory / (self.session + ".jsonl")).write_text('{"type":"assistant"}\n')
                self.write(self.left)
                # Resolving a recorded folder can stall on a network share or bring up
                # a macOS privacy prompt, and the search finds the transcript anyway.
                with mock.patch.object(sync.os.path, "realpath", side_effect=AssertionError("realpath")):
                    self.assertEqual(sync.sync_history(self.config)["copied"], 1)
                self.assertEqual(json.loads(self.file(self.right).read_text())["cwd"], str(cwd))

    def test_lists_project_folders_once_per_run_and_only_when_needed(self):
        self.write(self.left)
        with mock.patch.object(sync, "transcript_index", wraps=sync.transcript_index) as index:
            sync.sync_history(self.config)
            self.assertEqual(index.call_count, 0)
            # Claude Code deletes old transcripts, while Desktop keeps their sessions.
            for directory in (self.left, self.right):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.write(directory)
            self.assertEqual(sync.sync_history(self.config)["skipped"], 2)
            self.assertEqual(index.call_count, 1)

    def test_unreadable_project_folder_does_not_hide_a_transcript(self):
        if os.geteuid() == 0:
            self.skipTest("Root can read any folder")
        for name in ("-first", "-second"):
            (self.transcripts / name).mkdir()
        # The folder the search meets first is unreadable; the other holds the transcript.
        unreadable, saved = [self.transcripts / name for name in os.listdir(self.transcripts)
                             if name in ("-first", "-second")]
        unreadable.chmod(0)
        self.addCleanup(unreadable.chmod, 0o700)
        self.session = str(uuid.uuid4())
        self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
        (saved / (self.session + ".jsonl")).write_text('{"type":"assistant"}\n')
        self.write(self.left)
        self.assertEqual(sync.sync_history(self.config)["copied"], 1)

    def test_refuses_symlinked_project_folders_and_transcripts(self):
        outside = self.root / "outside"
        outside.mkdir()
        (self.transcripts / "-linked-repo").symlink_to(outside, target_is_directory=True)
        # A symlinked folder by its recorded name and through the search, and a
        # symlinked transcript in the recorded folder: either can lead anywhere.
        for cwd in ("/linked/repo", "/moved/repo", "/example/repo"):
            with self.subTest(cwd=cwd):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session, cwd=cwd)
                transcript = outside / (self.session + ".jsonl")
                transcript.write_text('{"type":"assistant"}\n')
                if cwd == "/example/repo":
                    (self.transcripts / "-example-repo" / transcript.name).symlink_to(transcript)
                self.write(self.left)
                sync.sync_history(self.config)
                self.assertFalse(self.file(self.right).exists())

    def test_skips_malformed_remote_missing_transcript_and_symlink_records(self):
        for changes in [
            {"cliSessionId": str(uuid.uuid4())},
            {"sshHost": "example.invalid"},
            {"cwd": "../../outside"},
            {"sessionId": "local_" + str(uuid.uuid4())},
        ]:
            with self.subTest(changes=changes):
                self.write(self.left, **changes)
                sync.sync_history(self.config)
                self.assertFalse(self.file(self.right).exists())
        self.file(self.left).write_text("{broken")
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())
        self.file(self.left).unlink()
        secret = self.root / "outside.json"
        secret.write_text(json.dumps(self.record))
        self.file(self.left).symlink_to(secret)
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())
        # A transcript found by its session ID elsewhere must not be a symlink either.
        self.file(self.left).unlink()
        other = str(uuid.uuid4())
        elsewhere = self.transcripts / "-elsewhere"
        elsewhere.mkdir()
        (elsewhere / (other + ".jsonl")).symlink_to(self.transcripts / "-example-repo" / (self.session + ".jsonl"))
        self.write(self.left, cliSessionId=other)
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_skips_records_over_the_size_bound(self):
        self.write(self.left)
        # Padding after valid JSON, so that a read cut at the bound would still parse.
        with self.file(self.left).open("a") as file:
            file.write(" " * sync.MAX_RECORD_BYTES)
        result = sync.sync_history(self.config)
        self.assertEqual(result["skipped"], 1)
        self.assertFalse(self.file(self.right).exists())

    def test_does_not_overwrite_malformed_destination(self):
        self.write(self.left)
        self.file(self.right).write_text("{broken")
        sync.sync_history(self.config)
        self.assertEqual(self.file(self.right).read_text(), "{broken")

    def test_corrupted_state_fails_closed(self):
        self.write(self.left)
        directory = self.root / "sync state"
        directory.mkdir()
        (directory / "state.json").write_text("{broken")
        with self.assertRaises((ValueError, RuntimeError)):
            sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_state_cannot_be_reused_for_another_account(self):
        self.write(self.left)
        sync.sync_history(self.config)
        other = self.namespace(self.right_profile)
        with self.assertRaises((ValueError, RuntimeError)):
            sync.sync_history({**self.config, "right": str(other)})
        self.assertFalse(self.file(other).exists())

    def test_rejects_symlinked_namespace(self):
        self.write(self.left)
        alias = self.left.parent / str(uuid.uuid4())
        alias.symlink_to(self.left, target_is_directory=True)
        with self.assertRaises((ValueError, RuntimeError, OSError)):
            sync.sync_history({**self.config, "left": str(alias)})

    def test_conflicts_can_be_resolved_explicitly_without_changing_other_sessions(self):
        self.write(self.left, title="Left version")
        self.write(self.right, title="Right version")
        sync.sync_history(self.config)
        sync.sync_history(self.config, resolve={self.file(self.left).name: "left"})
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Left version")
        self.assertTrue(list((self.root / "sync state/backups").rglob("*conflict*.json")))

    def test_misspelled_resolution_fails_without_writing(self):
        self.write(self.left, title="Left version")
        self.write(self.right, title="Right version")
        sync.sync_history(self.config)
        before = [self.file(d).read_bytes() for d in (self.left, self.right)]
        with self.assertRaises(ValueError):
            sync.sync_history(self.config, resolve={self.file(self.left).name: "lfet"})
        self.assertEqual([self.file(d).read_bytes() for d in (self.left, self.right)], before)

    def test_discovery_uses_current_official_account_and_rejects_ambiguous_gateway(self):
        appdata = self.root / "Library/Application Support"
        appdata.mkdir(parents=True)
        self.left_profile.rename(appdata / "Claude")
        self.right_profile.rename(appdata / "Claude-3p")
        official = appdata / "Claude"
        namespace = next((official / "claude-code-sessions").glob("*/*"))
        (official / "config.json").write_text(json.dumps({
            "lastKnownAccountUuid": namespace.parent.name,
            "lastActiveOrgUuid": namespace.name,
        }))
        found = sync.discover_config(self.root)
        self.assertEqual(found["left"], str(namespace))
        self.namespace(official)
        self.assertEqual(sync.discover_config(self.root)["left"], str(namespace))
        self.namespace(appdata / "Claude-3p")
        with self.assertRaises(ValueError):
            sync.discover_config(self.root)

    def test_cli_dry_run_and_once_use_explicit_namespaces(self):
        self.write(self.left)
        config = self.root / "config.json"
        config.write_text(json.dumps(self.config))
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--config", str(config), "--dry-run"],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["copied"], 1)
        self.assertFalse(self.file(self.right).exists())
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--config", str(config), "--once"],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.file(self.right).exists())
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--config", str(config), "--status"],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        status = json.loads(result.stdout)
        self.assertIn("last_result", status)
        # The summary only: sessions and their approval modes have an entry each.
        self.assertFalse({"sessions", "modes", "mode_changes"} & status.keys())

    def test_cli_model_map_applies_to_new_copies(self):
        self.write(self.left, model="claude-opus-5-6")
        config = self.root / "config.json"
        config.write_text(json.dumps(self.config))
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT), "--config", str(config), "--once",
             "--model-map", "right:claude-opus-5-6=claude-opus-5-5"],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(self.file(self.right).read_text())["model"], "claude-opus-5-5")

    def test_cli_rejects_malformed_model_maps(self):
        config = self.root / "config.json"
        config.write_text(json.dumps(self.config))
        for entry in ["right:a=", "gateway:a=b", "right: claude-opus-5-6 = claude-opus-5-5",
                      "right:a=b=c", "right:a\nb=c"]:
            with self.subTest(entry=entry), contextlib.redirect_stderr(io.StringIO()) as stderr:
                with self.assertRaises(SystemExit) as exited:
                    sync.main(["--config", str(config), "--dry-run", "--model-map", entry])
                self.assertEqual(exited.exception.code, 2)
                self.assertIn("--model-map takes left|right:FROM=TO", stderr.getvalue())

    def test_install_with_explicit_namespaces_keeps_the_saved_model_map(self):
        config = self.root / "config.json"
        config.write_text(json.dumps({**self.config, "model_map": {"right": {"claude-opus-5-6": "claude-opus-5-5"}}}))
        with mock.patch.object(sync.sys, "platform", "darwin"), contextlib.redirect_stdout(io.StringIO()):
            with mock.patch.object(sync, "install_service", return_value={}) as install:
                self.assertEqual(sync.main([
                    "--install", "--config", str(config), "--left", str(self.left), "--right", str(self.right),
                    "--state-dir", self.config["state_dir"], "--transcripts", self.config["transcripts"],
                    "--model-map", "right:claude-sonnet-5-6=claude-sonnet-5-5",
                ]), 0)
        self.assertEqual(install.call_args[0][0]["model_map"], {"right": {
            "claude-opus-5-6": "claude-opus-5-5", "claude-sonnet-5-6": "claude-sonnet-5-5",
        }})

    def test_status_flags_an_installed_service_without_a_recent_run(self):
        home = self.root / "home"
        config = self.root / "config.json"
        config.write_text(json.dumps(self.config))
        sync.sync_history(self.config)
        state_file = self.root / "sync state/state.json"
        state = json.loads(state_file.read_text())
        state["last_run_at"] -= 120
        state_file.write_text(json.dumps(state))
        agent = sync.agent_path(home)
        agent.parent.mkdir(parents=True)
        agent.write_bytes(plistlib.dumps({"Label": sync.LABEL}))

        def stale():
            result = subprocess.run(
                [sys.executable, "-B", str(SCRIPT), "--config", str(config), "--status"],
                capture_output=True, text=True, env={**os.environ, "HOME": str(home)},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)["stale"]

        # Installed after the last run, so the agent hasn't missed one yet.
        self.assertFalse(stale())
        os.utime(agent, (state["last_run_at"], state["last_run_at"]))
        self.assertTrue(stale())
        sync.sync_history(self.config)
        self.assertFalse(stale())

    def test_service_installs_standalone_private_files_and_uninstall_keeps_backups(self):
        home = self.root / "home with spaces"
        home.mkdir()
        config = {**self.config, "state_dir": str(
            home / ".local/share/claude-code-copilot/desktop-history-sync"
        )}

        def runner(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, "", "")

        # Like Homebrew's python3: a link into a versioned directory that upgrades remove.
        python = self.root / "bin" / "python3"
        python.parent.mkdir()
        python.symlink_to(sys.executable)
        with mock.patch.object(sys, "executable", str(python)):
            sync.install_service(config, home, runner=runner)
        service_dir = Path(config["state_dir"])
        agent = next((home / "Library/LaunchAgents").glob("*history-sync.plist"))
        data = plistlib.loads(agent.read_bytes())
        self.assertEqual(data["StartInterval"], 5)
        self.assertEqual(data["ProgramArguments"], [
            str(python), "-B", str(service_dir / "desktop-history-sync.py"),
            "--once", "--config", str(service_dir / "config.json"),
        ])
        self.assertTrue(Path(data["ProgramArguments"][2]).is_file())
        self.assertEqual(agent.stat().st_mode & 0o777, 0o600)
        installed_config = json.loads((service_dir / "config.json").read_text())
        self.assertEqual(installed_config["left"], str(self.left))
        self.write(self.left)
        result = subprocess.run(
            data["ProgramArguments"], capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(self.file(self.right).exists())
        backup = service_dir / "backups" / "keep.json"
        backup.parent.mkdir(exist_ok=True)
        backup.write_text("{}")
        sync.uninstall_service(home, runner=runner)
        self.assertFalse(agent.exists())
        self.assertTrue(backup.exists())

    def test_uninstall_refuses_an_unrelated_launch_agent(self):
        home = self.root / "home"
        agent = sync.agent_path(home)
        agent.parent.mkdir(parents=True)
        agent.write_bytes(plistlib.dumps({"Label": "com.example.other", "ProgramArguments": ["true"]}))
        calls = []
        with self.assertRaises(ValueError):
            sync.uninstall_service(home, runner=lambda args, **kwargs: calls.append(args))
        self.assertTrue(agent.exists())
        self.assertEqual(calls, [])

    def test_overwrite_backup_retention_does_not_remove_conflicts(self):
        self.write(self.left)
        sync.sync_history(self.config)
        for i in range(25):
            self.write(self.left, title="Title " + str(i))
            sync.sync_history(self.config)
        backups = (self.root / "sync state/backups").rglob("*.json")
        # Each update backs up the title it replaced; only the newest 20 remain.
        self.assertEqual(sorted(json.loads(p.read_text())["title"] for p in backups),
                         sorted("Title " + str(i) for i in range(4, 24)))
        self.write(self.left, title="Left conflict")
        self.write(self.right, title="Right conflict")
        sync.sync_history(self.config)
        conflict_backups = list((self.root / "sync state/backups").rglob("*conflict*.json"))
        self.assertEqual(len(conflict_backups), 2)

    def test_deleting_an_initial_conflict_does_not_resurrect_it(self):
        self.write(self.left, title="Left version")
        self.write(self.right, title="Right version")
        sync.sync_history(self.config)
        self.file(self.right).unlink()
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_failed_final_state_save_does_not_lose_mirror_presence(self):
        self.write(self.left)
        atomic_write = sync.atomic_write

        def fail_final_state(file, raw):
            if file.name == "state.json" and self.file(self.right).exists():
                raise OSError("Simulated interruption after metadata publication")
            atomic_write(file, raw)

        with mock.patch.object(sync, "atomic_write", side_effect=fail_final_state):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)
        self.assertTrue(self.file(self.right).exists())
        self.file(self.right).unlink()
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())

    def test_failed_or_interrupted_first_publication_retries_with_latest_source(self):
        replace = sync.os.replace
        for failure in (OSError(errno.ENOSPC, "Disk full"), SystemExit("Interrupted")):
            with self.subTest(failure=type(failure).__name__):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                self.write(self.left)

                def fail_publication(source, destination):
                    if Path(destination) == self.file(self.right):
                        raise failure
                    replace(source, destination)

                with mock.patch.object(sync.os, "replace", side_effect=fail_publication):
                    with self.assertRaises(type(failure)):
                        sync.sync_history(self.config)
                self.assertFalse(self.file(self.right).exists())
                before = {p: p.read_bytes() for p in self.right.iterdir()}
                state_file = self.root / "sync state/state.json"
                state_before = state_file.read_bytes()
                sync.sync_history(self.config, dry_run=True)
                self.assertEqual(state_file.read_bytes(), state_before)
                with self.active(self.right_profile):
                    sync.sync_history(self.config)
                self.assertEqual({p: p.read_bytes() for p in self.right.iterdir()}, before)
                self.write(self.left, title="Changed after interruption")
                sync.sync_history(self.config)
                self.assertTrue(self.file(self.right).exists())
                self.assertEqual(json.loads(self.file(self.right).read_text())["title"],
                                 "Changed after interruption")
                self.assertFalse(list(self.right.glob(".history-sync-*.pending")))

    def test_a_first_copy_whose_rename_failed_raises_no_mode(self):
        # (the mode the session is copied in, the mode the user then sets there, the mode of the session
        # restored on the other side), from either side, with the restored session as it is or with
        # another title, which the user then resolves in favor of the session's own record.
        rows = [
            # M365's rows,
            ("plan", "plan", "auto"), ("plan", "default", "auto"), ("auto", "default", "auto"),
            ("bypassPermissions", "default", "auto"),
            # and the same with the session restored in Manual.
            ("auto", "auto", "default"), ("plan", "auto", "default"), ("bypassPermissions", "auto", "default"),
        ]
        cases = [row + (start, conflicting) for row in rows
                 for start in ("left", "right") for conflicting in (False, True)]
        for initial, chosen, restored, start, conflicting in cases:
            with self.subTest(row=(initial, chosen, restored), start=start, conflicting=conflicting):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode=initial)
                self.fail_rename_into(target)
                # Before the retry, the user sets the session's mode, and restores the session on the
                # other side from a backup.
                self.set_mode(source, chosen)
                self.write(target, permissionMode=restored, **({"title": "Restored"} if conflicting else {}))
                resolve = None
                if conflicting:
                    self.assertEqual(sync.sync_history(self.config)["conflicts"], 1)
                    resolve = {self.file(source).name: start}
                preview = sync.sync_history(self.config, dry_run=True, resolve=resolve)
                self.assertEqual(sync.sync_history(self.config, resolve=resolve), preview)
                # The two sides never agreed on a mode, so neither is raised: both wait until they agree.
                self.assertEqual(json.loads(self.file(source).read_text())["permissionMode"], chosen)
                record = json.loads(self.file(target).read_text())
                self.assertEqual((record["permissionMode"], record["title"]), (restored, "Original conversation"))

    def test_a_first_copy_whose_folder_was_restored_after_a_failed_rename_raises_no_mode(self):
        # (the side the session starts on, its title and mode in the restored folder, the mode the user
        # then sets on the session's own side)
        for start, title, restored, chosen in [
            ("left", "Original conversation", "auto", "plan"), ("right", "Original conversation", "auto", "plan"),
            ("left", "Restored", "auto", "plan"), ("right", "Restored", "auto", "plan"),
            # In the copy's own mode, but with another title, so still not the published copy.
            ("left", "Restored", "plan", "auto"), ("right", "Restored", "plan", "auto"),
        ]:
            with self.subTest(start=start, title=title, restored=restored):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode="plan")
                self.fail_rename_into(target)
                # The user restores the other side's folder from a backup that has the session.
                # That removes the staged file, as a successful rename would.
                for staged in target.glob(".history-sync-*.pending"):
                    staged.unlink()
                self.write(target, permissionMode=restored, title=title)
                self.set_mode(source, chosen)
                preview = sync.sync_history(self.config, dry_run=True)
                result = sync.sync_history(self.config)
                self.assertEqual(result, preview)
                self.assertEqual(json.loads(self.file(source).read_text())["permissionMode"], chosen)
                self.assertEqual(json.loads(self.file(target).read_text())["permissionMode"], restored)
                # With another title, the two records are a conflict, kept with backups, rather than
                # the restored one replacing the session's.
                other = title != "Original conversation"
                state = json.loads((self.root / "sync state" / "state.json").read_text())
                self.assertEqual(bool(state["sessions"][self.file(source).name].get("conflict")), other)
                self.assertEqual([json.loads(self.file(d).read_text())["title"] for d in (source, target)],
                                 ["Original conversation", title])
                backups = self.root / "sync state" / "backups" / ("local_" + self.session)
                self.assertEqual(len(list(backups.glob("*conflict*.json"))), 2 * int(other))

    def test_a_restored_record_that_cannot_be_read_at_first_still_keeps_another_title_as_a_conflict(self):
        self.write(self.left, permissionMode="plan")
        self.fail_rename_into(self.right)
        # Gateway's folder is restored from a backup, removing the staged file, but the record can't
        # be read until the next run, when it has another title.
        for staged in self.right.glob(".history-sync-*.pending"):
            staged.unlink()
        self.file(self.right).write_text("{broken")
        sync.sync_history(self.config)
        self.write(self.right, permissionMode="auto", title="Restored")
        self.assertEqual(sync.sync_history(self.config)["conflicts"], 1)
        self.assertEqual([json.loads(self.file(d).read_text())["title"] for d in (self.left, self.right)],
                         ["Original conversation", "Restored"])

    def test_an_abandoned_first_copy_is_held_even_if_the_run_stops_after_removing_it(self):
        self.write(self.left, permissionMode="plan")
        self.fail_rename_into(self.right)
        self.set_mode(self.left, "default")
        self.write(self.right, permissionMode="auto")
        self.stop_after_removing_staged(self.right)
        self.assertFalse(list(self.right.glob(".history-sync-*.pending")))
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["default", "auto"])

    def test_an_abandoned_first_copy_remembers_the_record_it_found_there(self):
        for start in ("left", "right"):
            with self.subTest(start=start):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode="plan")
                self.fail_rename_into(target)
                # A record restored there is found by the run that abandons the copy, which stops right
                # after removing the staged file. The record is then deleted.
                self.write(target, permissionMode="auto")
                self.stop_after_removing_staged(target)
                self.file(target).unlink()
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertFalse(self.file(target).exists())

    def test_an_abandoned_first_copy_is_held_while_the_record_there_cannot_be_read(self):
        self.write(self.left, permissionMode="plan")
        self.fail_rename_into(self.right)
        self.set_mode(self.left, "default")
        # The record restored in Gateway can't be read in the run that abandons the copy.
        self.file(self.right).write_text("{broken")
        sync.sync_history(self.config)
        self.write(self.right, permissionMode="auto")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["default", "auto"])

    def test_an_abandoned_first_copy_with_nothing_there_is_held_until_a_copy_is_published(self):
        # How the run that abandons the copy, with nothing on the other side, goes:
        recoveries = [
            # the session's record can't be read then, so nothing is copied, and a record restored on
            # the other side must not raise either side;
            "unreadable",
            # the same when copying the session again fails, for example for lack of space;
            "restaging fails",
            # the session is copied again, in its own mode, which replaces the hold, so the mode the
            # other side shows later is carried over.
            "copied again",
        ]
        # (the session's mode, the mode the user then sets there, the mode the other side then shows)
        pairs = [("plan", "default", "auto"), ("auto", "auto", "default")]
        cases = [(start, recovery, pair) for start in ("left", "right") for recovery in recoveries for pair in pairs]
        for start, recovery, (initial, chosen, shown) in cases:
            with self.subTest(start=start, recovery=recovery, initial=initial):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode=initial)
                self.fail_rename_into(target)
                self.set_mode(source, chosen)
                if recovery == "unreadable":
                    saved = self.file(source).read_bytes()
                    self.file(source).write_text("{broken")
                    sync.sync_history(self.config)
                    self.file(source).write_bytes(saved)
                elif recovery == "restaging fails":
                    self.interrupt(lambda file: file.parent == target and file.name.endswith(".pending"))
                else:
                    sync.sync_history(self.config)
                    self.assertEqual(json.loads(self.file(target).read_text())["permissionMode"], chosen)
                self.write(target, permissionMode=shown)
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                expected = shown if recovery == "copied again" else chosen
                self.assertEqual([json.loads(self.file(d).read_text())["permissionMode"] for d in (source, target)],
                                 [expected, shown])

    def test_a_first_copy_that_left_no_pending_entry_holds_a_record_restored_there(self):
        # (the session's mode, the mode the user then sets there, the mode of the session restored on
        # the other side): neither side may be raised.
        pairs = [("plan", "default", "auto"), ("auto", "auto", "default")]
        ways = ["staged write fails", "state save fails", "deferred"]
        cases = [(start, way, pair) for start in ("left", "right") for way in ways for pair in pairs]
        for start, way, (initial, chosen, restored) in cases:
            with self.subTest(start=start, way=way, initial=initial):
                self.session = str(uuid.uuid4())
                self.record.update(sessionId="local_" + self.session, cliSessionId=self.session)
                self.transcript(self.session)
                source, target = (self.left, self.right) if start == "left" else (self.right, self.left)
                self.write(source, permissionMode=initial)
                # The first copy leaves no pending entry: writing the staged file or saving the state
                # fails, for example for lack of space, or the copy waits while the other side is open.
                if way == "staged write fails":
                    self.interrupt(lambda file: file.parent == target and file.name.endswith(".pending"))
                elif way == "state save fails":
                    self.interrupt(lambda file: file.name == "state.json")
                else:
                    with self.active(self.right_profile if target == self.right else self.left_profile):
                        self.assertGreater(sync.sync_history(self.config)["deferred"], 0)
                self.assertFalse(self.file(target).exists())
                # The user changes the session's mode, and restores it on the other side from a backup.
                self.set_mode(source, chosen)
                self.write(target, permissionMode=restored)
                preview = sync.sync_history(self.config, dry_run=True)
                self.assertEqual(sync.sync_history(self.config), preview)
                self.assertEqual([json.loads(self.file(d).read_text())["permissionMode"] for d in (source, target)],
                                 [chosen, restored])

    def test_a_first_copy_that_1_1_0_published_before_it_stopped_is_held(self):
        self.write(self.left)
        # The run stops once it has published the copy, in Auto, before its final save.
        self.interrupt(lambda file: file.name == "state.json" and self.file(self.right).exists())
        # 1.1.0 recorded its pending copy without a mode or inodes.
        state_file = self.root / "sync state" / "state.json"
        state = json.loads(state_file.read_text())
        for key in ("mode", "staged_inode", "folder_inode"):
            state["sessions"][self.file(self.left).name]["pending"].pop(key, None)
        state_file.write_text(json.dumps(state))
        self.set_mode(self.right, "default")
        sync.sync_history(self.config)
        self.assertEqual(self.modes(), ["auto", "default"])

    def test_failed_update_does_not_resurrect_a_subsequently_deleted_mirror(self):
        self.write(self.left)
        sync.sync_history(self.config)
        self.write(self.left, title="New source")
        replace = sync.os.replace

        def fail_publication(source, destination):
            if Path(destination) == self.file(self.right):
                raise OSError(errno.ENOSPC, "Disk full")
            replace(source, destination)

        with mock.patch.object(sync.os, "replace", side_effect=fail_publication):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)
        self.file(self.right).unlink()
        sync.sync_history(self.config)
        self.assertFalse(self.file(self.right).exists())
        self.assertFalse(list(self.right.glob(".history-sync-*.pending")))

    def test_published_pending_record_can_follow_a_later_source_edit(self):
        self.write(self.left)
        atomic_write = sync.atomic_write

        def fail_final_state(file, raw):
            if file.name == "state.json" and self.file(self.right).exists():
                raise OSError("Interrupted after publication")
            atomic_write(file, raw)

        with mock.patch.object(sync, "atomic_write", side_effect=fail_final_state):
            with self.assertRaises(OSError):
                sync.sync_history(self.config)
        self.write(self.left, title="Later source edit")
        result = sync.sync_history(self.config)
        self.assertEqual(result["conflicts"], 0)
        self.assertEqual(json.loads(self.file(self.right).read_text())["title"], "Later source edit")

    def test_rejects_pending_publication_paths_outside_the_namespace(self):
        self.write(self.left)
        sync.sync_history(self.config)
        path = self.root / "sync state/state.json"
        state = json.loads(path.read_text())
        state["sessions"][self.file(self.left).name]["pending"] = {
            "side": "right", "staging": "../outside.json", "fingerprint": "0" * 64,
        }
        path.write_text(json.dumps(state))
        with self.assertRaises(ValueError):
            sync.sync_history(self.config)

    def test_checks_the_approval_mode_of_a_pending_first_copy(self):
        self.write(self.left)
        sync.sync_history(self.config)
        path = self.root / "sync state/state.json"
        state = json.loads(path.read_text())
        row = state["sessions"][self.file(self.left).name]
        # Nothing is staged under this name, so the next run finds the publication done.
        pending = {"side": "right", "staging": ".history-sync-" + "0" * 32 + ".pending", "fingerprint": row["left"]}
        for fields, valid in [
            # Older versions wrote neither field.
            ({}, True),
            ({"mode": "plan"}, True),
            # The marker names the source, and comes only with the Manual a copy starts in instead.
            ({"mode": "default", "mode_changes": ["left"]}, True),
            ({"mode": "plan", "mode_changes": ["left"]}, False),
            ({"mode": "default", "mode_changes": ["right"]}, False),
            ({"mode": "bypassPermissions"}, False),
            ({"mode_changes": ["left"]}, False),
            ({"mode": "default", "mode_changes": ["middle"]}, False),
        ]:
            with self.subTest(fields=fields):
                row["pending"] = {**pending, **fields}
                path.write_text(json.dumps(state))
                if valid:
                    sync.sync_history(self.config)
                else:
                    with self.assertRaises(ValueError):
                        sync.sync_history(self.config)

    def test_checks_the_inodes_of_a_pending_first_copy(self):
        self.write(self.left)
        sync.sync_history(self.config)
        path = self.root / "sync state/state.json"
        state = json.loads(path.read_text())
        row = state["sessions"][self.file(self.left).name]
        pending = {"side": "right", "staging": ".history-sync-" + "0" * 32 + ".pending", "fingerprint": row["left"]}
        for fields, valid in [
            # Older versions wrote neither.
            ({"mode": "auto"}, True),
            ({"mode": "auto", "staged_inode": 0, "folder_inode": 2 ** 40}, True),
            # They come only with a first copy's mode.
            ({"staged_inode": 0, "folder_inode": 1}, False),
            ({"mode": "auto", "staged_inode": 1}, False),
            ({"mode": "auto", "folder_inode": 1}, False),
            ({"mode": "auto", "staged_inode": -1, "folder_inode": 1}, False),
            ({"mode": "auto", "staged_inode": True, "folder_inode": 1}, False),
            ({"mode": "auto", "staged_inode": 1, "folder_inode": 1.0}, False),
            ({"mode": "auto", "staged_inode": "1", "folder_inode": 1}, False),
        ]:
            with self.subTest(fields=fields):
                row["pending"] = {**pending, **fields}
                path.write_text(json.dumps(state))
                if valid:
                    sync.sync_history(self.config)
                else:
                    with self.assertRaises(ValueError):
                        sync.sync_history(self.config)

    def test_rejects_invalid_approval_mode_state(self):
        self.write(self.left)
        sync.sync_history(self.config)
        path = self.root / "sync state/state.json"
        state = json.loads(path.read_text())
        name = self.file(self.left).name
        for key, value in [("modes", {name: "bypassPermissions"}), ("mode_changes", {name: ["middle"]}),
                           ("mode_changes", {name: "left"}), ("pending_modes", {name: "right"}),
                           ("pending_modes", {name: {"side": "middle", "to": "auto"}}),
                           ("pending_modes", {name: {"side": "right", "to": "bypassPermissions"}})]:
            with self.subTest(key=key, value=value):
                path.write_text(json.dumps({**state, key: value}))
                with self.assertRaises(ValueError):
                    sync.sync_history(self.config)

    def test_rejects_relative_storage_and_transcript_paths_before_installation(self):
        for field in ("state_dir", "transcripts"):
            with self.subTest(field=field):
                with self.assertRaises(ValueError):
                    sync.sync_history({**self.config, field: "."}, dry_run=True)


if __name__ == "__main__":
    unittest.main()
