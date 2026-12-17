"""One bounded, isolated primitive. The parent supplies JSON and a hard deadline."""
import http.client
import ipaddress
import json
import re
import socket
import ssl
import sys
from urllib.parse import urlsplit

LIMIT = 256 * 1024


def fetch(url, permissions, timeout):
    target = urlsplit(url)
    host = target.hostname
    if (not host or target.scheme != "https" or target.port not in (443, None) or target.username is not None
            or target.fragment or "http:" + host not in permissions):
        raise ValueError("只允许白名单中的 HTTPS 域名")
    addresses = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    for item in addresses:
        address = ipaddress.ip_address(item[4][0])
        if not address.is_global or address.is_multicast or getattr(address, "ipv4_mapped", None):
            raise ValueError("不允许访问非公网地址")
    connection = http.client.HTTPSConnection(host, timeout=timeout, context=ssl.create_default_context())
    # Connect only to the address we checked. TLS still verifies the original hostname.
    connection._create_connection = lambda *a, **kw: socket.create_connection((addresses[0][4][0], 443), timeout)
    try:
        path = (target.path or "/") + ("?" + target.query if target.query else "")
        connection.request("GET", path, headers={"Accept-Encoding": "identity"})
        r = connection.getresponse()
        if not 200 <= r.status < 300:
            raise ValueError(f"HTTP {r.status}，不跟随跳转")
        data = r.read(LIMIT+1)
        if len(data) > LIMIT:
            raise ValueError("HTTP 响应过大")
        return {"status": r.status, "text": data.decode("utf-8")}
    finally:
        connection.close()


def regex(fn, args):
    text, pattern = args["text"], args["pattern"]
    if len(pattern) > 256 or len(text) > 64000 or re.search(r"\{\d{5,}", pattern):
        raise ValueError("正则或输入过长")
    rx = re.compile(pattern)
    if fn == "search":
        hit = rx.search(text)
        return hit[0] if hit else None
    if fn == "replace":
        if len(args["replacement"]) > 128:
            raise ValueError("替换文本太长")
        return rx.sub(lambda _: args["replacement"], text, count=1024)
    matches = []
    for m in rx.finditer(text):
        matches.append(m[1] if rx.groups else m[0])
        if len(matches) > 1024:
            raise ValueError("匹配过多")
    return matches


def main():
    try:
        job = json.loads(sys.stdin.buffer.read())
        if job["op"] == "http":
            value = fetch(job["args"]["url"], job["permissions"], job["timeout"])
        else:
            value = regex(job["fn"], job["args"])
        raw = json.dumps({"result": value}, ensure_ascii=False).encode()
        if len(raw) > LIMIT:
            raise ValueError("输出过大")
    except Exception as exc:
        raw = json.dumps({"error": str(exc)[:160] if type(exc) is ValueError else "访问失败或参数无效"}).encode()
    sys.stdout.buffer.write(raw)


if __name__ == "__main__":
    main()
