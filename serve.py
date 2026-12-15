"""같은 와이파이의 태블릿에서 열 수 있게 이 폴더를 https로 띄운다.

실행: python serve.py   (끄기: Ctrl+C)
카메라·마이크·방향 센서는 https에서만 켜지므로 자체 서명 인증서를 쓴다.
태블릿에서 처음 열 때 '안전하지 않음' 경고가 나오면 '고급 → 계속'을 누른다.
"""
import http.server
import os
import socket
import ssl
import subprocess
import sys

PORT = 8443
ROOT = os.path.dirname(os.path.abspath(__file__))
CERT_DIR = os.path.join(ROOT, "certs")
CERT = os.path.join(CERT_DIR, "cert.pem")
KEY = os.path.join(CERT_DIR, "key.pem")


def lan_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith("127."))


def ensure_cert(ips):
    if os.path.exists(CERT) and os.path.exists(KEY):
        return
    os.makedirs(CERT_DIR, exist_ok=True)
    san = ",".join(["DNS:localhost", "IP:127.0.0.1"] + [f"IP:{ip}" for ip in ips])
    openssl = "openssl"
    git_openssl = r"C:\Program Files\Git\mingw64\bin\openssl.exe"
    if os.path.exists(git_openssl):
        openssl = git_openssl
    subprocess.run(
        [openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825",
         "-keyout", KEY, "-out", CERT, "-subj", "/CN=room-sonar-local",
         "-addext", f"subjectAltName={san}"],
        check=True, capture_output=True,
    )


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      ".js": "text/javascript", ".mjs": "text/javascript",
                      ".wasm": "application/wasm", ".onnx": "application/octet-stream",
                      ".json": "application/json"}

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def send_head(self):
        # 인증서 키와 서버 코드는 내보내지 않는다
        p = self.path.split("?", 1)[0].lower()
        if p.startswith("/certs") or p.endswith(".py") or p.endswith(".bat"):
            self.send_error(404)
            return None
        return super().send_head()

    def end_headers(self):
        if self.path.startswith("/models/"):
            self.send_header("Cache-Control", "public, max-age=604800")
        else:
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        if "/models/" in self.path or self.path.endswith(".html") or self.path == "/":
            sys.stdout.write("%s  %s\n" % (self.address_string(), fmt % args))


def main():
    ips = lan_ips()
    ensure_cert(ips)
    httpd = http.server.ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(CERT, KEY)
    httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
    print("태블릿에서 아래 주소를 여세요 (같은 와이파이):")
    for ip in ips:
        print(f"  https://{ip}:{PORT}/room.html")
    print(f"이 PC에서: https://localhost:{PORT}/room.html")
    print("끄기: Ctrl+C")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
