#!/usr/bin/env python3
"""Configure a single private HTTPS relay hostname for this local Pebble build."""
import argparse
import json
from pathlib import Path
import re


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('hostname', help='Hostname only, without a scheme, port, path, or token')
    host = parser.parse_args().hostname.lower()
    label = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
    if len(host) > 253 or not re.fullmatch(rf'{label}(?:\.{label})+', host):
        parser.error('pass only the DNS hostname of the private relay')

    root = Path(__file__).resolve().parent
    manifest = root / 'package.json'
    script = root / 'src/pkjs/index.js'
    data = json.loads(manifest.read_text())
    permissions = data['pebble']['usesPermissions']
    internet, = [permission for permission in permissions if permission['name'] == 'Internet']
    source, count = re.subn(r'^var RELAY_ORIGIN = "https://[a-z0-9.-]+";$',
                            f'var RELAY_ORIGIN = "https://{host}";', script.read_text(), flags=re.M)
    if count != 1:
        raise SystemExit('Expected one relay origin; no files changed.')
    internet['parameters']['domains'] = [host]
    script.write_text(source)
    manifest.write_text(json.dumps(data, indent=2) + '\n')
    print('Configured the local relay hostname and Internet permission. Run pebble build.')


if __name__ == '__main__':
    main()
