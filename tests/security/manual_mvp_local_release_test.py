"""LOCAL-RELEASE: root's release command on the server, which replaced the SSH dispatcher.

Root runs it from a clean checkout of the receipt's commit. It must run only that
checkout's reviewed server files, with the receipt's values and a clean environment,
and refuse before the runner starts whenever an input is not what root reviewed.
"""

import hashlib
import importlib.util
import json
import os
import pathlib
import tempfile
import unittest
from unittest import mock


REPO = pathlib.Path(__file__).resolve().parents[2]
SOURCE = REPO / "scripts/manual-mvp-local-release.py"
spec = importlib.util.spec_from_file_location("manual_mvp_local_release", SOURCE)
local = importlib.util.module_from_spec(spec)
spec.loader.exec_module(local)

COMMIT = "a" * 40
RUN_ID = "123"
BACKEND = "ghcr.io/pavelars/capital-tracker-backend@sha256:" + "b" * 64
FRONTEND = "ghcr.io/pavelars/capital-tracker-frontend@sha256:" + "c" * 64
POSTGRES = "ghcr.io/pavelars/capital-tracker-postgres@sha256:" + "d" * 64


def receipt_with(**changes):
    receipt = {
        "version": 1, "commit": COMMIT, "runId": RUN_ID, "installation": "fresh",
        "backend": BACKEND, "frontend": FRONTEND, "postgres": POSTGRES,
        "files": {name: "f" * 64 for name in local.FILES},
    }
    receipt.update(changes)
    return receipt


class Server:
    """A private temporary layout: root's checkout, the runtime directory and git."""

    def __init__(self, directory):
        self.root = pathlib.Path(directory).resolve()
        self.checkout = self.root / "checkout"
        self.receipts = self.root / "receipts"
        self.docker = self.root / "docker-config"
        self.runtime = self.root / "runtime"
        for path in (self.checkout / "scripts", self.checkout / "deploy", self.receipts, self.runtime):
            path.mkdir(mode=0o755, parents=True)
        for name in (*local.RUNTIME_FILES, ".env"):
            (self.runtime / name).write_text("synthetic")
            (self.runtime / name).chmod(0o600)
        contents = {
            "runner": b"#!/usr/bin/env bash\necho runner\n",
            "inventory": b"#!/usr/bin/env bash\necho inventory\n",
            "normalizer": b"{ print }\n",
            "compose": b"services: {}\n",
            "pins": (REPO / "deploy/manual-mvp-infrastructure-pins.json").read_bytes(),
            "resume": b"#!/usr/bin/python3 -I\n",
        }
        self.hashes = {}
        for name, content in contents.items():
            path = self.checkout / local.FILES[name]
            path.write_bytes(content)
            path.chmod(0o644)
            self.hashes[name] = hashlib.sha256(content).hexdigest()
        # What git reports: a clean checkout at the commit, and main at the same commit.
        self.status = ""
        self.head = COMMIT
        self.main = [COMMIT]
        self.git_calls = []
        self.config = local.Config(self.checkout, self.docker, os.getuid(), self.root, self.runtime,
                                   receipts_dir=self.receipts, git=self.git)

    def git(self, config, *args):
        self.git_calls.append(args)
        if args[0] == "status":
            return self.status
        if args[0] == "rev-parse":
            return self.head
        if args[0] == "ls-remote":
            head = self.main.pop(0) if len(self.main) > 1 else self.main[0]
            if head is None:
                raise local.Refusal("could not read main from GitHub")
            return head + "\trefs/heads/main"
        raise AssertionError(args)

    def receipt(self, **changes):
        return receipt_with(files=dict(self.hashes), **changes)

    def write_receipt(self, receipt, raw=None, name="receipt.json"):
        path = self.receipts / name
        path.write_bytes(raw if raw is not None else json.dumps(receipt).encode())
        path.chmod(0o600)
        return path


class LocalReleaseFlow(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.server = Server(self.directory.name)
        self.calls = []
        self.codes = []

    def tearDown(self):
        self.directory.cleanup()

    def runner(self, argv, environment):
        self.calls.append((argv, environment))
        return self.codes.pop(0) if self.codes else 0

    def execute(self, *arguments):
        return local.execute(list(arguments), self.server.config, self.runner)

    def release(self, operation="release", **changes):
        path = self.server.write_receipt(self.server.receipt(**changes))
        return self.execute(operation, str(path))

    def test_inventory_runs_only_the_checkout_read_only_script(self):
        self.assertEqual(self.execute("inventory"), 0)
        argv, environment = self.calls[0]
        self.assertEqual(argv, ["/bin/bash", str(self.server.checkout / "scripts/manual-mvp-inventory.sh")])
        self.assertEqual(set(environment), {"PATH", "HOME", "LANG", "LC_ALL", "DOCKER_CONFIG", "RELEASE_ROOT"})
        self.assertEqual(environment["RELEASE_ROOT"], str(self.server.runtime))
        self.assertTrue(environment["PATH"].endswith(":/snap/docker/current/bin"))

    def test_release_runs_preflight_then_deploy_with_receipt_values_and_a_clean_environment(self):
        receipt = self.server.receipt()
        path = self.server.write_receipt(receipt)
        with mock.patch.dict(os.environ, {"CAPITAL_LOCAL_LEAK": "must-not-pass", "BASH_ENV": "/tmp/attacker",
                                          "RELEASE_ROOT": "/tmp/attacker"}):
            self.assertEqual(self.execute("release", str(path)), 0)
        (preflight, before), (argv, environment) = self.calls
        runner = str(self.server.checkout / "scripts/manual-mvp-release.sh")
        self.assertEqual(preflight, ["/bin/bash", runner, "preflight", COMMIT])
        self.assertEqual(argv, ["/bin/bash", runner, "deploy", COMMIT, BACKEND, FRONTEND])
        self.assertEqual(before, environment)
        self.assertEqual(environment, {
            "PATH": local.SAFE_PATH, "HOME": "/root", "LANG": "C.UTF-8", "LC_ALL": "C.UTF-8",
            # Never root's general registry login.
            "DOCKER_CONFIG": str(self.server.docker),
            "RELEASE_ROOT": str(self.server.runtime),
            "RELEASE_RUNTIME_FILE": str(self.server.runtime / ".env.release"),
            "RELEASE_BACKUP_KEY_FILE": str(self.server.runtime / ".backup-key"),
            "RELEASE_INSTALLATION": "fresh",
            "RELEASE_POSTGRES_IMAGE": POSTGRES,
            "RELEASE_COMPOSE_FILE": str(self.server.checkout / "docker-compose.yml"),
            "RELEASE_RESUME_HELPER": str(self.server.checkout / "scripts/manual-mvp-resume.py"),
            "RELEASE_PINS_FILE": str(self.server.checkout / "deploy/manual-mvp-infrastructure-pins.json"),
            "RELEASE_USED_RECEIPTS_DIR": str(self.server.receipts / "used"),
        })

    def test_preflight_runs_only_the_preflight(self):
        self.assertEqual(self.release("preflight", installation="existing"), 0)
        self.assertEqual([argv[2:] for argv, _ in self.calls], [["preflight", COMMIT]])
        self.assertEqual(self.calls[0][1]["RELEASE_INSTALLATION"], "existing")

    def test_deploy_never_starts_after_a_failed_preflight(self):
        self.codes = [1]
        self.assertEqual(self.release(), 1)
        self.assertEqual(len(self.calls), 1)
        self.codes = [0, 3]
        self.assertEqual(self.release(), 3)
        self.assertEqual(self.calls[-1][0][2], "deploy")

    def test_refuses_a_checkout_with_changes_at_another_commit_or_behind_main(self):
        for change in ({"status": " M docker-compose.yml"}, {"head": "b" * 40}, {"main": ["b" * 40]}, {"main": [None]}):
            with self.subTest(change=change):
                server = Server(tempfile.mkdtemp(dir=self.directory.name))
                for key, value in change.items():
                    setattr(server, key, value)
                path = server.write_receipt(server.receipt())
                self.assertRaises(local.Refusal, local.execute, ["release", str(path)], server.config, self.runner)
        self.assertEqual(self.calls, [])

    def test_reads_main_from_the_repository_itself_and_again_before_deploy(self):
        self.server.main = [COMMIT, "b" * 40]
        self.assertRaisesRegex(local.Refusal, "main", self.release)
        self.assertEqual([argv[2] for argv, _ in self.calls], ["preflight"])
        remote = [args for args in self.server.git_calls if args[0] == "ls-remote"]
        self.assertEqual(remote[0], ("ls-remote", "--exit-code", "https://github.com/PavelArs/capital-tracker.git",
                                     "refs/heads/main"))
        self.assertEqual(len(remote), 2)

    def test_fresh_and_managed_existing_releases_do_not_require_the_legacy_env(self):
        (self.server.runtime / ".env").unlink()
        self.assertEqual(self.release("preflight"), 0)
        self.assertRaises(local.Refusal, self.release, "preflight", installation="existing")
        (self.server.runtime / ".release-managed-env").write_text("generated-runtime-only")
        self.assertEqual(self.release("preflight", installation="existing"), 0)
        self.assertEqual(len(self.calls), 2)

    def test_resume_activation_passes_its_installation_to_the_runner(self):
        (self.server.runtime / ".env").unlink()
        self.assertEqual(self.release("preflight", installation="resume-activation"), 0)
        self.assertEqual(self.calls[0][1]["RELEASE_INSTALLATION"], "resume-activation")

    def test_refuses_a_missing_linked_writable_or_duplicate_key_receipt(self):
        missing = self.server.receipts / "missing.json"
        self.assertRaises(local.Refusal, self.execute, "release", str(missing))
        target = self.server.write_receipt(self.server.receipt(), name="elsewhere.json")
        link = self.server.receipts / "link.json"
        link.symlink_to(target)
        self.assertRaises(local.Refusal, self.execute, "release", str(link))
        target.chmod(0o666)
        self.assertRaises(local.Refusal, self.execute, "release", str(target))
        raw = json.dumps(self.server.receipt())
        duplicate = self.server.write_receipt(None, raw=('{"installation":"existing",' + raw[1:]).encode())
        self.assertRaises(local.Refusal, self.execute, "release", str(duplicate))
        self.assertEqual(self.calls, [])

    def test_refuses_a_checkout_file_that_differs_from_the_receipt(self):
        path = self.server.write_receipt(self.server.receipt())
        for name in local.FILES:
            with self.subTest(name=name):
                file = self.server.checkout / local.FILES[name]
                original = file.read_bytes()
                file.write_bytes(original + b"\n# altered\n")
                self.assertRaisesRegex(local.Refusal, "differs from the receipt", self.execute, "release", str(path))
                file.write_bytes(original)
        self.assertEqual(self.calls, [])

    def test_refuses_checkout_files_that_another_account_could_replace(self):
        path = self.server.write_receipt(self.server.receipt())
        for target in (self.server.checkout / "scripts/manual-mvp-release.sh", self.server.checkout / "scripts",
                       self.server.checkout):
            with self.subTest(target=target.name):
                mode = target.stat().st_mode & 0o777
                target.chmod(mode | 0o022)
                try:
                    self.assertRaises(local.Refusal, self.execute, "release", str(path))
                    if target.is_dir():
                        # The inventory script lives there too.
                        self.assertRaises(local.Refusal, self.execute, "inventory")
                finally:
                    target.chmod(mode)
        self.assertEqual(self.calls, [])

    def test_refuses_unreviewed_postgres_source_pins(self):
        pins = json.loads((REPO / "deploy/manual-mvp-infrastructure-pins.json").read_text())
        pins["postgres"]["dockerfile"] = "attacker.Dockerfile"
        content = json.dumps(pins).encode()
        (self.server.checkout / local.FILES["pins"]).write_bytes(content)
        self.server.hashes["pins"] = hashlib.sha256(content).hexdigest()
        self.assertRaisesRegex(local.Refusal, "pins", self.release)
        self.assertEqual(self.calls, [])

    def test_refuses_a_receipt_naming_infrastructure_the_release_no_longer_runs(self):
        self.assertRaises(local.Refusal, self.release, redis="redis@sha256:" + "0" * 64)
        self.assertEqual(self.calls, [])

    def test_refuses_a_replaceable_runtime_secret_or_directory(self):
        for name in local.RUNTIME_FILES:
            with self.subTest(name=name):
                path = self.server.runtime / name
                path.chmod(0o666)
                self.assertRaises(local.Refusal, self.release)
                path.chmod(0o600)
        (self.server.runtime / ".backup-key").unlink()
        self.assertRaises(local.Refusal, self.release)
        (self.server.runtime / ".backup-key").write_text("synthetic")
        self.server.runtime.chmod(0o777)
        try:
            self.assertRaises(local.Refusal, self.release)
        finally:
            self.server.runtime.chmod(0o755)
        self.assertEqual(self.calls, [])

    def test_refuses_a_foreign_or_linked_entry_anywhere_in_the_runtime_directory(self):
        nested = self.server.runtime / "releases" / "previous"
        nested.mkdir(parents=True)
        (nested / "state").write_text("synthetic")
        self.assertEqual(self.release("preflight"), 0)
        (nested / "state").chmod(0o646)
        self.assertRaises(local.Refusal, self.release, "preflight")
        (nested / "state").chmod(0o600)
        (nested / "link").symlink_to("/etc/shadow")
        self.assertRaises(local.Refusal, self.release, "preflight")
        self.assertEqual(len(self.calls), 1)

    @unittest.skipIf(os.geteuid() == 0, "root-owned files always satisfy the check")
    def test_only_named_runtime_paths_are_delegated_to_the_application_account(self):
        runtime = self.server.runtime
        (runtime / ".mfa-key").write_bytes(b"k" * 32)
        (runtime / ".mfa-key").chmod(0o600)
        (runtime / "operator").mkdir(mode=0o700)
        (runtime / "operator" / "recovery.json").write_text("{}")
        me = os.getuid()
        # Delegated paths are checked against the application uid, everything else against root/owner.
        self.assertRaises(local.Refusal, local.check_trusted_tree, runtime, me, self.server.root,
                          local.APPLICATION_OWNED, me + 4242)
        local.check_trusted_tree(runtime, me, self.server.root, (), None)
        (runtime / "operator" / "link").symlink_to("/etc/shadow")
        self.assertRaises(local.Refusal, local.check_trusted_tree, runtime, me, self.server.root,
                          local.APPLICATION_OWNED, me)

    @unittest.skipUnless(os.geteuid() == 0, "requires root to assign the application uid")
    def test_application_uid_is_accepted_only_at_delegated_paths(self):
        runtime = self.server.runtime
        (runtime / ".mfa-key").write_bytes(b"k" * 32)
        (runtime / "operator").mkdir(mode=0o700)
        (runtime / "operator" / "enrollment.json").write_text("{}")
        for path in (runtime / ".mfa-key", runtime / "operator", runtime / "operator" / "enrollment.json"):
            os.chown(path, 1000, 1000)
        local.check_trusted_tree(runtime, 0, self.server.root, local.APPLICATION_OWNED, 1000)
        config = local.Config(self.server.checkout, self.server.docker, 0, self.server.root, runtime, 1000,
                              receipts_dir=self.server.receipts, git=self.server.git)
        path = self.server.write_receipt(self.server.receipt())
        self.assertEqual(local.execute(["preflight", str(path)], config, self.runner), 0)
        (runtime / ".env").write_text("synthetic legacy env")
        os.chown(runtime / ".env", 1000, 1000)
        self.assertRaises(local.Refusal, local.execute, ["preflight", str(path)], config, self.runner)
        self.assertEqual(len(self.calls), 1)

    def test_refuses_docker_cli_plugins_in_the_registry_configuration(self):
        (self.server.docker / "cli-plugins").mkdir(parents=True)
        self.assertRaises(local.Refusal, self.release)
        self.assertRaises(local.Refusal, self.execute, "inventory")
        self.assertEqual(self.calls, [])

    def test_uses_registry_credentials_only_from_the_trusted_root_configuration(self):
        self.server.docker.mkdir(mode=0o700)
        auth = self.server.docker / "config.json"
        auth.write_text("{}")
        auth.chmod(0o600)
        self.assertEqual(self.release("preflight"), 0)
        self.assertEqual(self.calls[0][1]["DOCKER_CONFIG"], str(self.server.docker))
        auth.chmod(0o666)
        self.assertRaisesRegex(local.Refusal, "config.json: group or world writable", self.release, "preflight")
        auth.chmod(0o600)
        auth.write_text(json.dumps({"cliPluginsExtraDirs": ["/tmp/attacker"]}))
        self.assertRaises(local.Refusal, self.execute, "inventory")
        self.assertEqual(len(self.calls), 1)


class LocalReleaseEntryPoint(unittest.TestCase):
    def test_accepts_only_its_three_operations(self):
        with tempfile.TemporaryDirectory() as directory:
            server = Server(directory)
            path = str(server.write_receipt(server.receipt()))
            for arguments in ([], ["deploy", path], ["release"], ["inventory", path], ["preflight", path, "extra"],
                              ["--shell"], ["release", path, "--force"]):
                with self.subTest(arguments=arguments):
                    self.assertRaises(local.Refusal, local.execute, arguments, server.config, lambda *_: 0)

    @unittest.skipIf(os.geteuid() == 0, "requires an unprivileged test user")
    def test_refuses_to_run_without_root(self):
        with mock.patch.object(local, "execute") as execute:
            self.assertEqual(local.main(["manual-mvp-local-release.py", "inventory"]), 2)
        execute.assert_not_called()


class ReceiptValidation(unittest.TestCase):
    def test_accepts_every_installation_the_runner_knows(self):
        for installation in ("existing", "fresh", "resume-activation"):
            with self.subTest(installation=installation):
                receipt = receipt_with(installation=installation)
                self.assertEqual(local.validate_receipt(receipt), receipt)

    def test_rejects_malformed_identity_or_an_unknown_installation(self):
        for changes in ({"commit": "A" * 40}, {"commit": "a" * 39}, {"runId": "0"}, {"runId": "01"},
                        {"runId": 123}, {"installation": "other"}, {"version": 2}, {"version": True}):
            with self.subTest(changes=changes):
                self.assertRaises(local.Refusal, local.validate_receipt, receipt_with(**changes))

    def test_rejects_unpinned_swapped_or_foreign_images(self):
        receipt = receipt_with()
        for field in ("backend", "frontend", "postgres"):
            with self.subTest(field=field):
                self.assertRaises(local.Refusal, local.validate_receipt, {**receipt, field: "alpine:latest"})
        for changes in (
            {"backend": FRONTEND, "frontend": BACKEND},
            {"frontend": "ghcr.io/other/capital-tracker-frontend@sha256:" + "c" * 64},
            {"postgres": "postgres@sha256:" + "d" * 64},
        ):
            with self.subTest(changes=changes):
                self.assertRaises(local.Refusal, local.validate_receipt, {**receipt, **changes})

    def test_rejects_unknown_fields_retired_images_and_invalid_file_hashes(self):
        receipt = receipt_with()
        for changed in (
            {**receipt, "shell": "id"},
            {**receipt, "redis": "redis@sha256:" + "e" * 64},
            {**receipt, "files": {**receipt["files"], "runner": "0"}},
            {**receipt, "files": {**receipt["files"], "agent": "f" * 64}},
            None,
        ):
            with self.subTest(changed=changed if changed is None else sorted(changed)):
                self.assertRaises(local.Refusal, local.validate_receipt, changed)


class TrustedFileAcceptance(unittest.TestCase):
    def test_rejects_symlink_and_writable_file_or_ancestor(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            file = root / "runner"
            file.write_text("fixed")
            local.check_trusted_file(file, os.getuid(), stop_at=root)
            file.chmod(0o666)
            self.assertRaises(local.Refusal, local.check_trusted_file, file, os.getuid(), root)
            file.chmod(0o600)
            link = root / "link"
            link.symlink_to(file)
            self.assertRaises(local.Refusal, local.check_trusted_file, link, os.getuid(), root)
            root.chmod(0o777)
            self.assertRaises(local.Refusal, local.check_trusted_file, file, os.getuid(), root)


class SnapPluginBoundary(unittest.TestCase):
    def test_only_root_managed_current_link_and_trusted_resolved_tree_are_allowed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory).resolve()
            revision = root / "snap/docker/3613"
            plugins = revision / "usr/libexec/docker/cli-plugins"
            plugins.mkdir(parents=True)
            (plugins / "docker-compose").write_text("synthetic native plugin")
            (revision / "bin").mkdir()
            (revision / "bin/docker").write_text("synthetic native client")
            current = revision.with_name("current")
            current.symlink_to(revision, target_is_directory=True)
            config_dir = root / "config"
            config_dir.mkdir()
            fixed = current / "usr/libexec/docker/cli-plugins"
            settings = config_dir / "config.json"
            settings.write_text(json.dumps({"cliPluginsExtraDirs": [str(fixed)], "auths": {"ghcr.io": {"auth": "synthetic"}}}))
            config = local.Config(root / "checkout", docker_config_dir=config_dir, owner_uid=os.getuid(), stop_at=root)
            with mock.patch.object(local, "SNAP_PLUGINS_DIR", fixed):
                local.check_registry_config(config)
                plugins.chmod(0o777)
                self.assertRaises(local.Refusal, local.check_registry_config, config)
                plugins.chmod(0o755)
                native = revision / "bin/docker"
                native.chmod(0o666)
                self.assertRaises(local.Refusal, local.check_registry_config, config)
                native.chmod(0o644)
                config_dir.joinpath("cli-plugins").mkdir()
                self.assertRaises(local.Refusal, local.check_registry_config, config)
                config_dir.joinpath("cli-plugins").rmdir()
                actual = revision / "usr/libexec"
                renamed = actual.with_name("actual-libexec")
                actual.rename(renamed)
                actual.symlink_to(renamed, target_is_directory=True)
                self.assertRaises(local.Refusal, local.check_registry_config, config)


if __name__ == "__main__":
    unittest.main()
