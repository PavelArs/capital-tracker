#!/usr/bin/env python3
"""Write the release receipt that the owner approves (docs/manual-mvp-release.md).

Usage: manual-mvp-receipt.py COMMIT RUN_ID INSTALLATION BACKEND FRONTEND POSTGRES OUTPUT

Run from the reviewed checkout of COMMIT after the identical tested images were
promoted. File digests describe the server files the release runs; image
references are immutable registry digests. The receipt contains no secrets. The pull
agent and root's local release command (scripts/manual-mvp-local-release.py) check it.
"""

import hashlib
import importlib.util
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]

_spec = importlib.util.spec_from_file_location('manual_mvp_local_release', ROOT / 'scripts/manual-mvp-local-release.py')
local = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(local)

SOURCES = local.FILES


def build_receipt(commit, run_id, installation, backend, frontend, postgres, root=ROOT):
    root = pathlib.Path(root)
    pins = local.parse_json((root / SOURCES['pins']).read_bytes())
    receipt = {
        'version': 1,
        'commit': commit,
        'runId': run_id,
        'installation': installation,
        'backend': backend,
        'frontend': frontend,
        'postgres': postgres,
        'files': {name: hashlib.sha256((root / path).read_bytes()).hexdigest() for name, path in SOURCES.items()},
    }
    if installation == 'resume-fresh':
        receipt['resumeOrigin'] = pins['resumeOrigin']
    return local.validate_receipt(receipt)


def validate_bootstrap_receipt(path, postgres, expected_commit, root=ROOT, owner_uid=0, stop_at=None):
    """Read root-reviewed metadata before bootstrap; the local release runs it afterwards."""
    _, content = local.check_trusted_file(pathlib.Path(path), owner_uid, stop_at, local.MAX_RECEIPT_BYTES)
    receipt = local.validate_receipt(local.parse_json(content))
    if receipt['commit'] != expected_commit:
        raise local.Refusal('bootstrap checkout differs from reviewed receipt')
    if receipt['installation'] != 'fresh' or receipt['postgres'] != postgres:
        raise local.Refusal('bootstrap differs from reviewed fresh receipt')
    for name, source in SOURCES.items():
        if hashlib.sha256((pathlib.Path(root) / source).read_bytes()).hexdigest() != receipt['files'][name]:
            raise local.Refusal('bootstrap source differs from reviewed receipt')
    return receipt


def main(argv):
    if len(argv) != 8:
        print(__doc__.strip().splitlines()[2], file=sys.stderr)
        return 2
    try:
        receipt = build_receipt(*argv[1:7])
    except (local.Refusal, KeyError, TypeError, OSError) as error:
        print('receipt refused: {}'.format(error), file=sys.stderr)
        return 1
    pathlib.Path(argv[7]).write_text(json.dumps(receipt, indent=2, sort_keys=True) + '\n')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
