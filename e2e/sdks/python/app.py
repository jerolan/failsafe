import logging
import os
import sys

import sentry_sdk

case = os.environ.get("CASE", "crash")

# Only the DSN points to Failsafe.
sentry_sdk.init(
    dsn=os.environ["SENTRY_DSN"],
    release="billing@2.0.1",
    environment="staging",
    traces_sample_rate=1.0 if case == "telemetry" else None,
)


def charge(amount):
    try:
        return amount / 0
    except ZeroDivisionError as error:
        raise RuntimeError(f"Cannot charge {amount}") from error


def crash():
    raise ValueError("Invoice has no lines")


def rich():
    sentry_sdk.set_user({"id": "42", "email": "ana@example.com"})
    sentry_sdk.set_tag("payment", "card")
    sentry_sdk.set_context("order", {"id": 1234, "total": 19.5})
    logging.info("Opened order 1234")
    sentry_sdk.add_breadcrumb(category="cart", message="Added book", level="info")
    try:
        charge(20)
    except RuntimeError as error:
        sentry_sdk.capture_exception(error)


def message():
    sentry_sdk.capture_message(os.environ.get("TEXT", "Stock is low"), level="warning")


def limits():
    for message in ["First failure", "Second failure"]:
        sentry_sdk.capture_message(message)
        sentry_sdk.flush(10)


def cron():
    from sentry_sdk.crons import capture_checkin
    run = capture_checkin(monitor_slug="stock", status="in_progress", monitor_config={
        "schedule": {"type": "interval", "value": 3, "unit": "hour"},
    })
    capture_checkin(monitor_slug="stock", status="ok", check_in_id=run, duration=1.5)


def logs():
    sentry_sdk.logger.info("Checkout started")


def telemetry():
    if sentry_sdk.VERSION.startswith("1."):
        # Version 1 has no logs and has other names for these functions.
        with sentry_sdk.configure_scope() as scope:
            scope.add_attachment(bytes=b"book\npen\n", filename="cart.txt")
        sentry_sdk.Hub.current.start_session()
        with sentry_sdk.start_transaction(name="checkout"):
            sentry_sdk.capture_exception(RuntimeError("Checkout failed"))
        sentry_sdk.Hub.current.end_session()
        return
    scope = sentry_sdk.get_isolation_scope()
    scope.add_attachment(bytes=b"book\npen\n", filename="cart.txt")
    scope.start_session()
    with sentry_sdk.start_span(name="checkout"):
        sentry_sdk.logger.info("Checkout started")
        sentry_sdk.capture_exception(RuntimeError("Checkout failed"))
    scope.end_session()


def privacy():
    request = {"x": "demo"}
    try:
        password = request["x"]
        raise ValueError("Cannot validate password")
    except ValueError as error:
        sentry_sdk.capture_exception(error)


globals()[case]()
sentry_sdk.flush(10)
