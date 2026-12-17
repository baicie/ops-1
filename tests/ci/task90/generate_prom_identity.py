#!/usr/bin/env python3
"""Create the two query identities the connector contract requires.

The Kernel normally constructs these and signs them into the request; this
harness exercises the connector through the Node proxy, so it must present the
same shape. The values are opaque test identities, not authorization.
"""
import json
import sys
import uuid

query_id = str(uuid.uuid4())
fingerprint = 'sha256:' + ('a' * 64)
json.dump({'queryId': query_id, 'queryFingerprint': fingerprint}, sys.stdout, sort_keys=True)
