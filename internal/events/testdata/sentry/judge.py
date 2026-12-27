import json, sys, logging
from unittest import mock
from sentry.runner import configure
configure(skip_service_validation=True)
logging.disable(logging.CRITICAL)
from sentry.conf.server import DEFAULT_GROUPING_CONFIG
from sentry.event_manager import EventManager, get_event_type, materialize_metadata
from sentry.grouping.api import apply_server_side_fingerprinting, get_default_grouping_config_dict, load_grouping_config
from sentry.grouping.fingerprinting import FingerprintingConfig
from sentry.grouping.strategies.configurations import GROUPING_CONFIG_CLASSES
from sentry.services import eventstore
from sentry.stacktraces.processing import normalize_stacktraces_for_grouping
conf = get_default_grouping_config_dict(DEFAULT_GROUPING_CONFIG)
fp = FingerprintingConfig.from_json({"rules": []}, bases=GROUPING_CONFIG_CLASSES[DEFAULT_GROUPING_CONFIG].fingerprinting_bases)
for line in sys.stdin:
    name, data = json.loads(line)
    try:
        m = EventManager(data=data, grouping_config=conf); m.normalize(); d = m.get_data()
        normalize_stacktraces_for_grouping(d, load_grouping_config(conf))
        d.setdefault("fingerprint", ["{{ default }}"])
        apply_server_side_fingerprinting(d, fp)
        e = eventstore.backend.create_event(project_id=1, data=d); e.project = mock.Mock(id=1)
        v = e.get_grouping_variants()
        # Grouping can choose a main exception. Materialize its title afterwards.
        d = e.data
        t = get_event_type(d)
        d.update(materialize_metadata(d, t, t.get_metadata(d)))
        out = {"title": d.get("title"), "culprit": d.get("culprit"), "hashes": e.get_hashes(), "variants": {k: x.description for k, x in v.items() if x.contributes}}
    except Exception as x:
        out = {"error": repr(x)[:300]}
    print(json.dumps([name, out]), flush=True)
