import logging
import sys

from opentelemetry.exporter.otlp.proto.http import Compression
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.sdk._logs import LoggerProvider, LoggingHandler
from opentelemetry.sdk._logs.export import SimpleLogRecordProcessor
from opentelemetry.sdk.resources import Resource

endpoint, key, message = sys.argv[1:]
provider = LoggerProvider(resource=Resource.create({"service.name": "checkout"}))
exporter = OTLPLogExporter(endpoint=endpoint, headers={"Authorization": "Bearer " + key}, compression=Compression.Gzip)
provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
logger = logging.getLogger("checkout.payment")
logger.addHandler(LoggingHandler(logger_provider=provider))
logger.warning(message)
provider.shutdown()
