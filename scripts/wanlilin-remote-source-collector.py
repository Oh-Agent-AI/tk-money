#!/usr/bin/env python3
"""Fixed-source, read-only collector. Designed for SSH forced-command execution."""
import base64
import datetime
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
import signal
import socket
import ssl
import sys
import time

HOST = "www.gov.uk"
SOURCES = {
    "capture-school": "/schools-admissions/how-to-apply",
    "capture-home-education": "/home-education",
    "capture-childcare": "/tax-free-childcare",
    "capture-school-meals": "/apply-free-school-meals",
    "capture-working-childcare": "/free-childcare-if-working/check-youre-eligible",
}
MAX = 1024 * 1024

def deadline(*_):
    raise TimeoutError("deadline exceeded")

def capture(path):
    started = time.monotonic()
    answers = sorted({x[4][0] for x in socket.getaddrinfo(HOST, 443, socket.AF_UNSPEC, socket.SOCK_STREAM)})
    if not answers or any(not ipaddress.ip_address(a).is_global or ipaddress.ip_address(a).is_multicast for a in answers):
        raise ValueError("nonpublic DNS")
    peer = next((a for a in answers if ipaddress.ip_address(a).version == 4), None)
    if not peer:
        raise ValueError("no public IPv4")
    ctx = ssl.create_default_context()
    conn = http.client.HTTPSConnection(HOST, port=443, timeout=12, context=ctx)
    conn._create_connection = lambda _address, timeout, source_address=None: socket.create_connection((peer, 443), timeout, source_address)
    try:
        conn.connect()
        if conn.sock.getpeername()[0] != peer:
            raise ValueError("peer mismatch")
        conn.request("GET", path, headers={"Accept": "text/html", "Accept-Encoding": "identity", "User-Agent": "Oh-Agent-Work official source reader"})
        response = conn.getresponse()
        content_type = response.getheader("Content-Type", "")
        encoding = response.getheader("Content-Encoding", "").lower()
        if response.status != 200 or content_type.split(";", 1)[0].strip().lower() != "text/html" or encoding not in ("", "identity"):
            raise ValueError("response rejected status=" + str(response.status))
        raw = response.read(MAX + 1)
        if not raw or len(raw) > MAX:
            raise ValueError("body size")
        raw.decode("utf-8", errors="strict")
        return {"version": 1, "url": "https://" + HOST + path, "status": response.status, "contentType": content_type, "peerAddress": peer,
                "dnsAnswers": answers, "retrievedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z"),
                "rawSha256": hashlib.sha256(raw).hexdigest(), "rawBytes": len(raw), "rawBase64": base64.b64encode(raw).decode("ascii"),
                "elapsedMs": int((time.monotonic() - started) * 1000)}
    finally:
        conn.close()

def main():
    # No shell arguments, arbitrary URL, proxy, redirects, credentials, cookies or browser.
    command = os.environ.get("SSH_ORIGINAL_COMMAND", "")
    if command not in SOURCES:
        print("collector: unsupported command", file=sys.stderr)
        return 2
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(22)
    try:
        with open(os.path.join(os.path.expanduser("~"), ".wanlilin-collector.lock"), "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            print(json.dumps(capture(SOURCES[command]), separators=(",", ":")))
        return 0
    except Exception as exc:
        print("collector: " + type(exc).__name__ + ": " + str(exc)[:150], file=sys.stderr)
        return 1
    finally:
        signal.alarm(0)

if __name__ == "__main__":
    sys.exit(main())
