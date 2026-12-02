#!/usr/bin/python3 -I
"""Root's release command on the server (docs/manual-mvp-release.md, "Local release").

The pull agent (docs/pull-release-agent.md) releases every approved release of an
existing installation. Root runs this for the rest: a new server (`fresh`), the
interrupted activation (`resume-activation`), a release while the agent cannot, and the
read-only inventory. (`resume-fresh` is retired: promotion refuses it; its checks stay.) It replaced the SSH release dispatcher (owner
decision 2026-12-02): nothing reaches the server from outside, and running this as root is
the approval.

Run as root from a clean Git checkout of the receipt's commit that only root can change:
  manual-mvp-local-release.py inventory          read-only deployment inventory
  manual-mvp-local-release.py preflight RECEIPT  the runner's checks only; changes nothing
  manual-mvp-local-release.py release RECEIPT    preflight, then deploy

RECEIPT is the receipt a cd.yml run promoted (its `manual-mvp-release-receipt` artifact),
saved where only root can change it. Before the runner starts, this checks that:
- the receipt is well formed and names this checkout's commit;
- main on GitHub is still at that commit (again right before deploy);
- this checkout's server files match the receipt's hashes and only root can change them;
- only root can change the runtime directory and the registry configuration.
The runner then runs from this checkout with the receipt's images and a clean environment.
Run `release` inside tmux or screen; a signal to this command never kills the runner.
"""

import hashlib
import json
import os
import pathlib
import re
import signal
import stat
import subprocess
import sys

MAX_RECEIPT_BYTES = 64 * 1024
MAX_TRUSTED_FILE_BYTES = 1024 * 1024
MAX_TREE_ENTRIES = 100000

ROOT = pathlib.Path(__file__).resolve().parents[1]
RECEIPTS_DIR = pathlib.Path('/etc/capital-tracker/release-receipts')
DOCKER_CONFIG_DIR = pathlib.Path('/etc/capital-tracker/docker-config')
RUNTIME_DIR = pathlib.Path('/var/snap/docker/common/capital-tracker')
RUNTIME_FILES = ('.env.release', '.backup-key')
# Bootstrap gives the container user (uid 1000, `node`) its MFA key and the operator
# output directory. Only these exact runtime paths may belong to that account; the
# runner never writes through them as root and symlinks remain refused everywhere.
APPLICATION_UID = 1000
APPLICATION_OWNED = ('.mfa-key', 'operator')
REGISTRY_NAMESPACE = 'pavelars'
REPOSITORY_URL = 'https://github.com/PavelArs/capital-tracker.git'

# Server files the release runs, by receipt name: paths in the checkout. The receipt
# carries their hashes (scripts/manual-mvp-receipt.py; the pull agent uses the same set).
FILES = {
    'runner': 'scripts/manual-mvp-release.sh',
    'inventory': 'scripts/manual-mvp-inventory.sh',
    'normalizer': 'scripts/normalize-release-snapshot.awk',
    'compose': 'docker-compose.yml',
    'pins': 'deploy/manual-mvp-infrastructure-pins.json',
    'resume': 'scripts/manual-mvp-resume.py',
}
INSTALLATIONS = ('existing', 'fresh', 'resume-fresh', 'resume-activation')
SAFE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/docker/current/bin'
SNAP_PLUGINS_DIR = pathlib.Path('/snap/docker/current/usr/libexec/docker/cli-plugins')
GIT_TIMEOUT_SECONDS = 120

COMMIT = re.compile(r'[a-f0-9]{40}')
RUN_ID = re.compile(r'[1-9][0-9]{0,19}')
SHA256 = re.compile(r'[a-f0-9]{64}')
APPLICATION_IMAGE = {
    name: re.compile(r'ghcr\.io/' + REGISTRY_NAMESPACE + '/capital-tracker-' + name + r'@sha256:[a-f0-9]{64}')
    for name in ('backend', 'frontend')
}
INFRASTRUCTURE_IMAGE = {
    'postgres': re.compile(r'ghcr\.io/' + REGISTRY_NAMESPACE + r'/capital-tracker-postgres@sha256:[a-f0-9]{64}'),
}

RECEIPT_KEYS = {
    'version', 'commit', 'runId', 'installation',
    'backend', 'frontend', 'postgres', 'files',
}
RESUME_ORIGIN = {
    'commit': '0f479b3955aba1cf351a29e897c7ffbdc9909638',
    'ciRunId': '36900868365',
    'usedReceiptSha256': '56db9c19cfc8f5c5d08359e5f53f9c2122f369857123172f1e29168f4d61ebc3',
}
RESUME_POSTGRES = 'ghcr.io/pavelars/capital-tracker-postgres@sha256:c6a966be9561266a345c4c705a01a20fb82a061c3827e95b39e7127f7527f58f'

USAGE = 'Usage: manual-mvp-local-release.py inventory | preflight RECEIPT | release RECEIPT'


class Refusal(Exception):
    pass


def _reject_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Refusal('duplicate JSON key')
        result[key] = value
    return result


def _reject_constant(name):
    raise Refusal('non-finite JSON number')


def parse_json(data):
    if not isinstance(data, bytes):
        raise Refusal('expected bytes')
    try:
        text = data.decode('utf-8')
        # json.loads rejects any trailing value after optional whitespace.
        value = json.loads(text, object_pairs_hook=_reject_duplicates, parse_constant=_reject_constant)
    except Refusal:
        raise
    except (UnicodeDecodeError, ValueError, RecursionError) as error:
        raise Refusal('malformed JSON') from error
    if not isinstance(value, dict):
        raise Refusal('expected JSON object')
    return value


def _is_int(value, expected):
    return type(value) is int and value == expected


def _full(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def validate_receipt(receipt):
    if not isinstance(receipt, dict):
        raise Refusal('a release receipt is required')
    resume = receipt.get('installation') == 'resume-fresh'
    if set(receipt) != (RECEIPT_KEYS | {'resumeOrigin'} if resume else RECEIPT_KEYS):
        raise Refusal('unexpected receipt fields')
    if not _is_int(receipt['version'], 1):
        raise Refusal('unsupported receipt version')
    if not _full(COMMIT, receipt['commit']):
        raise Refusal('malformed commit')
    if not _full(RUN_ID, receipt['runId']):
        raise Refusal('malformed run id')
    if receipt['installation'] not in INSTALLATIONS:
        raise Refusal('unapproved installation mode')
    if resume and (receipt['commit'] == RESUME_ORIGIN['commit'] or receipt['runId'] == RESUME_ORIGIN['ciRunId']):
        raise Refusal('resume requires a distinct candidate approval')
    if resume and (receipt['resumeOrigin'] != RESUME_ORIGIN or receipt['postgres'] != RESUME_POSTGRES):
        raise Refusal('resume receipt differs from the interrupted installation')
    for field, pattern in APPLICATION_IMAGE.items():
        if not _full(pattern, receipt[field]):
            raise Refusal('unpinned application image')
    for field, pattern in INFRASTRUCTURE_IMAGE.items():
        if not _full(pattern, receipt[field]):
            raise Refusal('unpinned infrastructure image')
    files = receipt['files']
    if not isinstance(files, dict) or set(files) != set(FILES):
        raise Refusal('unexpected receipt file set')
    for digest in files.values():
        if not _full(SHA256, digest):
            raise Refusal('malformed file digest')
    return receipt


def _check_owner_and_mode(info, owner_uid):
    if info.st_uid not in (owner_uid, 0):
        raise Refusal('untrusted owner')
    if info.st_mode & 0o022:
        raise Refusal('group or world writable')


def _normalized(path):
    path = pathlib.Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise Refusal('trusted path must be absolute and normalized')
    return path


def _check_ancestors(path, owner_uid, stop_at):
    stop = pathlib.Path(stop_at) if stop_at is not None else None
    for parent in path.parents:
        parent_info = os.lstat(parent)
        if not stat.S_ISDIR(parent_info.st_mode):
            raise Refusal('trusted ancestor is not a directory')
        _check_owner_and_mode(parent_info, owner_uid)
        if stop is not None and parent == stop:
            return
    if stop is not None:
        raise Refusal('trusted boundary is not an ancestor')


def check_trusted_tree(path, owner_uid, stop_at=None, application_owned=(), application_uid=None):
    """Require a directory whose whole subtree only the owner (or root) can change.

    Every entry must be a non-symlink directory or regular file, owner/root-owned and
    not group/world writable, so a privileged process cannot be redirected through it.
    Top-level names in ``application_owned`` (and their subtrees) may instead belong to
    ``application_uid``; they are still symlink-free and not group/world writable.
    """
    path = _normalized(path)
    try:
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode):
            raise Refusal('trusted path is not a directory')
        _check_owner_and_mode(info, owner_uid)
        _check_ancestors(path, owner_uid, stop_at)
        count = 0
        pending = [(str(path), False)]
        while pending:
            directory, delegated = pending.pop()
            with os.scandir(directory) as entries:
                for entry in entries:
                    count += 1
                    if count > MAX_TREE_ENTRIES:
                        raise Refusal('trusted tree too large')
                    entry_info = entry.stat(follow_symlinks=False)
                    entry_delegated = delegated or (directory == str(path) and entry.name in application_owned)
                    if stat.S_ISDIR(entry_info.st_mode):
                        pending.append((entry.path, entry_delegated))
                    elif not stat.S_ISREG(entry_info.st_mode):
                        raise Refusal('untrusted entry type in {}'.format(directory))
                    allowed = application_uid if entry_delegated and application_uid is not None else owner_uid
                    try:
                        _check_owner_and_mode(entry_info, allowed)
                    except Refusal as refusal:
                        raise Refusal('{}: {}'.format(entry.path, refusal))
    except OSError as error:
        raise Refusal('trusted tree unavailable') from error


def check_trusted_file(path, owner_uid, stop_at=None, limit=MAX_TRUSTED_FILE_BYTES):
    """Return the SHA256 and content of a regular file that only the owner (or root) can replace.

    The file and every ancestor up to ``stop_at`` (or ``/``) must be non-symlink,
    owner/root-owned and not group/world writable. Content is hashed through a
    descriptor opened without following links and matched to the checked inode.
    """
    path = _normalized(path)
    try:
        info = os.lstat(path)
        if not stat.S_ISREG(info.st_mode):
            raise Refusal('trusted path is not a regular file')
        _check_owner_and_mode(info, owner_uid)
        _check_ancestors(path, owner_uid, stop_at)
        descriptor = os.open(str(path), os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_CLOEXEC', 0))
    except OSError as error:
        raise Refusal('trusted file unavailable: {}'.format(path)) from error
    try:
        opened = os.fstat(descriptor)
        if (opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino) or not stat.S_ISREG(opened.st_mode):
            raise Refusal('trusted file changed during verification')
        chunks = []
        size = 0
        while True:
            chunk = os.read(descriptor, 65536)
            if not chunk:
                break
            size += len(chunk)
            if size > limit:
                raise Refusal('trusted file too large')
            chunks.append(chunk)
    finally:
        os.close(descriptor)
    content = b''.join(chunks)
    return hashlib.sha256(content).hexdigest(), content


def _git(config, *args):
    environment = {'PATH': SAFE_PATH, 'HOME': '/root', 'LANG': 'C.UTF-8', 'GIT_TERMINAL_PROMPT': '0'}
    try:
        # `git status` would run a file system monitor that the repository configuration names.
        result = subprocess.run(['git', '-C', str(config.checkout_dir), '-c', 'core.fsmonitor=false'] + list(args),
                                env=environment,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                check=False, timeout=GIT_TIMEOUT_SECONDS)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Refusal('git {} failed: {}'.format(args[0], error)) from None
    if result.returncode != 0:
        raise Refusal('git {} failed'.format(args[0]))
    return result.stdout.decode('utf-8', 'replace').strip()


class Config:
    def __init__(self, checkout_dir=ROOT, docker_config_dir=DOCKER_CONFIG_DIR, owner_uid=0, stop_at=None,
                 runtime_dir=RUNTIME_DIR, application_uid=APPLICATION_UID, receipts_dir=RECEIPTS_DIR, git=_git):
        self.checkout_dir = pathlib.Path(checkout_dir)
        self.docker_config_dir = pathlib.Path(docker_config_dir)
        self.owner_uid = owner_uid
        self.stop_at = stop_at
        self.runtime_dir = pathlib.Path(runtime_dir)
        self.application_uid = application_uid
        self.receipts_dir = pathlib.Path(receipts_dir)
        self.git = git


def _file(config, name):
    return config.checkout_dir / FILES[name]


def read_receipt(path, config):
    """Root saved the receipt; it must be a regular file only root can change."""
    _, content = check_trusted_file(pathlib.Path(path).absolute(), config.owner_uid, config.stop_at,
                                    MAX_RECEIPT_BYTES)
    return validate_receipt(parse_json(content))


def check_git_dir(config):
    """Git runs what its repository configuration names, so only root may change that."""
    git_dir = config.checkout_dir / '.git'
    try:
        info = os.lstat(str(git_dir))
    except OSError as error:
        raise Refusal('the checkout has no .git directory') from error
    if not stat.S_ISDIR(info.st_mode):
        raise Refusal('the checkout .git is not a directory')
    try:
        _check_owner_and_mode(info, config.owner_uid)
    except Refusal as refusal:
        raise Refusal('{}: {}'.format(git_dir, refusal))
    check_trusted_file(git_dir / 'config', config.owner_uid, config.stop_at)


def check_checkout(config, commit):
    """A clean checkout of the receipt's commit, which is still the head of main."""
    check_git_dir(config)
    if config.git(config, 'status', '--porcelain', '--untracked-files=no'):
        raise Refusal('the checkout has local changes')
    if config.git(config, 'rev-parse', 'HEAD') != commit:
        raise Refusal('the checkout is not at the receipt commit; check out {}'.format(commit))
    remote = config.git(config, 'ls-remote', '--exit-code', REPOSITORY_URL, 'refs/heads/main').split()
    if not remote or remote[0] != commit:
        raise Refusal('main has moved on from the receipt commit; promote the new head instead')


def check_pins(content, receipt):
    pins = parse_json(content)
    source = pins.get('postgres')
    if (not isinstance(source, dict)
            or set(source) != {'tag', 'dockerfile', 'dockerfileSha256', 'baseRegistryDigest', 'registryDigest', 'originRevision'}
            or source['tag'] != 'capital-tracker-postgres:acceptance'
            or source['dockerfile'] != 'deploy/postgres.Dockerfile'
            or not _full(SHA256, source['dockerfileSha256'])
            or source['baseRegistryDigest'] != 'postgres@sha256:d8703cd7fba306b9fec9268ecedfa8a966846c053036a60e3635791957eb2f66'
            or source['registryDigest'] != RESUME_POSTGRES
            or source['originRevision'] != RESUME_ORIGIN['commit']
            or pins.get('resumeOrigin') != RESUME_ORIGIN):
        raise Refusal('invalid reviewed PostgreSQL source pins')
    if receipt['installation'] == 'resume-fresh' and receipt['postgres'] != source['registryDigest']:
        raise Refusal('resume PostgreSQL differs from reviewed original')
    # The derived PostgreSQL digest comes from the receipt, never its base pin.
    # The hash of this file binds the separately reviewed source inputs.


def verify_checkout(receipt, config):
    """Every server file of the checkout matches the receipt; the pins match its images."""
    for name, expected in sorted(receipt['files'].items()):
        digest, content = check_trusted_file(_file(config, name), config.owner_uid, config.stop_at)
        if digest != expected:
            raise Refusal('{} differs from the receipt'.format(FILES[name]))
        if name == 'pins':
            check_pins(content, receipt)


def check_snap_plugins(config):
    """Allow only the root-managed Snap revision link, then verify its real tree."""
    path = SNAP_PLUGINS_DIR
    revision = path.parents[3]  # /snap/docker/current, the one system-managed link.
    stop = pathlib.Path(config.stop_at) if config.stop_at is not None else pathlib.Path('/')
    try:
        chain = [path] + list(path.parents)
        for component in chain:
            info = os.lstat(component)
            if component == revision and stat.S_ISLNK(info.st_mode):
                if info.st_uid not in (0, config.owner_uid):
                    raise Refusal('untrusted Snap revision owner')
            else:
                if not stat.S_ISDIR(info.st_mode):
                    raise Refusal('untrusted Snap plugin ancestor')
                _check_owner_and_mode(info, config.owner_uid)
            if component == stop:
                break
        else:
            raise Refusal('trusted boundary is not an ancestor')
        check_trusted_tree(path.resolve(strict=True), config.owner_uid, config.stop_at)
        native = (revision / 'bin/docker').resolve(strict=True)
        info = os.lstat(native)
        if not stat.S_ISREG(info.st_mode):
            raise Refusal('untrusted native Snap client')
        _check_owner_and_mode(info, config.owner_uid)
        _check_ancestors(native, config.owner_uid, config.stop_at)
    except OSError as error:
        raise Refusal('trusted Snap plugins unavailable') from error


def check_registry_config(config):
    # Never use root's general registry login or plugins from the private config.
    if os.path.lexists(str(SNAP_PLUGINS_DIR.parents[3] / 'bin/docker')):
        check_snap_plugins(config)
    if not os.path.lexists(str(config.docker_config_dir)):
        return
    check_trusted_tree(config.docker_config_dir, config.owner_uid, config.stop_at)
    if os.path.lexists(str(config.docker_config_dir / 'cli-plugins')):
        raise Refusal('registry configuration must not contain CLI plugins')
    settings = config.docker_config_dir / 'config.json'
    if os.path.lexists(str(settings)):
        _, content = check_trusted_file(settings, config.owner_uid, config.stop_at)
        value = parse_json(content)
        if 'cliPluginsExtraDirs' in value:
            if value['cliPluginsExtraDirs'] != [str(SNAP_PLUGINS_DIR)]:
                raise Refusal('unapproved extra CLI plugin directory')
            check_snap_plugins(config)


def check_runtime(receipt, config):
    # The runner reads and writes throughout the runtime directory as root, so no other
    # account may own or be able to redirect any entry there.
    check_trusted_tree(config.runtime_dir, config.owner_uid, config.stop_at,
                       APPLICATION_OWNED, config.application_uid)
    for name in RUNTIME_FILES:
        check_trusted_file(config.runtime_dir / name, config.owner_uid, config.stop_at)
    if receipt['installation'] == 'existing' and not os.path.lexists(str(config.runtime_dir / '.release-managed-env')):
        check_trusted_file(config.runtime_dir / '.env', config.owner_uid, config.stop_at)


def _base_environment(config):
    return {'PATH': SAFE_PATH, 'HOME': '/root', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8',
            'DOCKER_CONFIG': str(config.docker_config_dir), 'RELEASE_ROOT': str(config.runtime_dir)}


def inventory_command(config):
    check_registry_config(config)
    check_trusted_file(_file(config, 'inventory'), config.owner_uid, config.stop_at)
    return ['/bin/bash', str(_file(config, 'inventory'))], _base_environment(config)


def runner_command(operation, receipt, config):
    """The fixed argv and complete environment of the runner of this checkout."""
    environment = _base_environment(config)
    environment.update({
        'RELEASE_RUNTIME_FILE': str(config.runtime_dir / '.env.release'),
        'RELEASE_BACKUP_KEY_FILE': str(config.runtime_dir / '.backup-key'),
        'RELEASE_INSTALLATION': receipt['installation'],
        'RELEASE_POSTGRES_IMAGE': receipt['postgres'],
        'RELEASE_COMPOSE_FILE': str(_file(config, 'compose')),
        'RELEASE_RESUME_HELPER': str(_file(config, 'resume')),
        'RELEASE_PINS_FILE': str(_file(config, 'pins')),
        'RELEASE_USED_RECEIPTS_DIR': str(config.receipts_dir / 'used'),
    })
    argv = ['/bin/bash', str(_file(config, 'runner')), operation, receipt['commit']]
    if operation == 'deploy':
        argv += [receipt['backend'], receipt['frontend']]
    return argv, environment


def execute(arguments, config, run):
    if arguments == ['inventory']:
        return run(*inventory_command(config))
    if len(arguments) != 2 or arguments[0] not in ('preflight', 'release'):
        raise Refusal(USAGE)
    operation = arguments[0]
    receipt = read_receipt(arguments[1], config)
    check_checkout(config, receipt['commit'])
    check_registry_config(config)
    verify_checkout(receipt, config)
    check_runtime(receipt, config)
    print('local {}: commit={} run={} installation={}'.format(
        operation, receipt['commit'], receipt['runId'], receipt['installation']), file=sys.stderr, flush=True)
    code = run(*runner_command('preflight', receipt, config))
    if code != 0 or operation == 'preflight':
        return code
    check_checkout(config, receipt['commit'])
    return run(*runner_command('deploy', receipt, config))


class Runner:
    """Runs the runner to its end; a signal to this command never kills it.

    Ctrl-C reaches the runner from the terminal on its own, and the runner's exit trap rolls
    back to the previous pair: killing it then would leave the application stopped. A
    signal only stops this command from starting anything after the runner ends.
    """

    SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP)

    def __init__(self):
        self.received = []

    def install(self):
        # A handler, not SIG_IGN: the runner must not inherit an ignored signal.
        for number in self.SIGNALS:
            signal.signal(number, self._remember)

    def _remember(self, number, frame):
        self.received.append(number)

    def __call__(self, argv, environment):
        if self.received:
            raise Refusal('stopped by signal {}; nothing more was started'.format(self.received[0]))
        process = subprocess.Popen(argv, env=environment, stdin=subprocess.DEVNULL, cwd='/')
        code = process.wait()
        return code if code >= 0 else 128 - code


def main(argv=None):
    argv = sys.argv if argv is None else argv
    try:
        if os.geteuid() != 0:
            raise Refusal('run as root on the server')
        runner = Runner()
        runner.install()
        return execute(list(argv[1:]), Config(), runner)
    except Refusal as refusal:
        print('refused: {}'.format(refusal), file=sys.stderr)
        return 2


if __name__ == '__main__':
    sys.exit(main())
