import logging
import sys

from opentelemetry.exporter.otlp.proto.http import Compression
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
from opentelemetry.sdk._logs.export import SimpleLogRecordProcessor
from opentelemetry.sdk.resources import Resource

endpoint, key, message, *options = sys.argv[1:]
extra = {"ratio": float("nan")} if "nan" in options else {}
provider = LoggerProvider(resource=Resource.create({"service.name": "checkout", **extra}))
exporter = OTLPLogExporter(endpoint=endpoint, headers={"Authorization": "Bearer " + key}, compression=Compression.Gzip)
provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
logger = logging.getLogger("checkout.payment")
logger.addHandler(LoggingHandler(logger_provider=provider))
logger.warning(message, extra=extra)
provider.shutdown()
