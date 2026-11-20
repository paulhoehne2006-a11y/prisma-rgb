"""Best-effort LAN discovery. Every probe is time-boxed and returns [] instead of raising."""
import json
import logging
import socket
import struct
import time

log = logging.getLogger("prisma.discovery")

SSDP_ADDR = ("239.255.255.250", 1982)
GOVEE_SCAN = ("239.255.255.250", 4001)
MDNS_ADDR = ("224.0.0.251", 5353)


def _yeelight(timeout):
    out = {}
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        s.settimeout(0.3)
        msg = 'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1982\r\nMAN: "ssdp:discover"\r\nST: wifi_bulb\r\n'
        s.sendto(msg.encode(), SSDP_ADDR)
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                data, addr = s.recvfrom(4096)
            except socket.timeout:
                continue
            txt = data.decode("utf-8", "replace")
            loc = next((ln.split(":", 1)[1].strip() for ln in txt.split("\r\n") if ln.lower().startswith("location:")), "")
            host, port = addr[0], 55443
            if loc.startswith("yeelight://"):
                hp = loc[len("yeelight://"):]
                host, _, p = hp.partition(":")
                port = int(p or 55443)
            name = next((ln.split(":", 1)[1].strip() for ln in txt.split("\r\n") if ln.lower().startswith("name:")), "")
            out[host] = {"kind": "yeelight", "host": host, "port": port, "name": name or f"Yeelight {host}"}
    finally:
        s.close()
    return list(out.values())


def _govee(timeout):
    out = {}
    rx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    tx = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        rx.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        rx.bind(("", 4002))
        rx.settimeout(0.3)
        tx.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
        tx.sendto(json.dumps({"msg": {"cmd": "scan", "data": {"account_topic": "reserve"}}}).encode(), GOVEE_SCAN)
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                data, addr = rx.recvfrom(4096)
            except socket.timeout:
                continue
            try:
                d = json.loads(data.decode("utf-8"))["msg"]["data"]
            except Exception:
                continue
            ip = d.get("ip") or addr[0]
            out[ip] = {"kind": "govee", "host": ip, "port": 4003, "name": d.get("sku") or f"Govee {ip}"}
    except OSError as e:  # port 4002 busy etc.
        log.info("govee scan: %s", e)
    finally:
        rx.close()
        tx.close()
    return list(out.values())


def _mdns_query(service):
    """Build a one-question mDNS PTR query packet."""
    q = b"".join(bytes([len(p)]) + p.encode() for p in service.split(".")) + b"\x00"
    return struct.pack(">HHHHHH", 0, 0, 1, 0, 0, 0) + q + struct.pack(">HH", 12, 1)


def _mdns(service, kind, port, timeout):
    """Collect responders for an mDNS service; the responder's IP is all we need."""
    out = {}
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    try:
        s.settimeout(0.3)
        s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        s.sendto(_mdns_query(service), MDNS_ADDR)
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            try:
                data, addr = s.recvfrom(9000)
            except socket.timeout:
                continue
            if service.split(".")[0].encode() in data:
                out[addr[0]] = {"kind": kind, "host": addr[0], "port": port, "name": f"{kind.upper()} {addr[0]}"}
    except OSError as e:
        log.info("mdns %s: %s", service, e)
    finally:
        s.close()
    return list(out.values())


def discover(kind=None, timeout=1.2):
    kinds = [kind] if kind else ["wled", "hue", "yeelight", "govee"]
    found = []
    for k in kinds:
        try:
            if k == "yeelight":
                found += _yeelight(timeout)
            elif k == "govee":
                found += _govee(timeout)
            elif k == "wled":
                found += _mdns("_wled._tcp.local", "wled", 21324, timeout)
            elif k == "hue":
                found += _mdns("_hue._tcp.local", "hue", 80, timeout)
        except Exception as e:  # never let discovery break the UI
            log.info("discover %s failed: %s", k, e)
    return found
