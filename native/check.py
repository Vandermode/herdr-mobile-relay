"""Exercise the compiled native companion and mutual authentication, without enrolling a device."""
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import socket
import subprocess
import sys

def digest(key, role, client, server):
    return hmac.new(key.encode(), f"herdr-remote/1/{role}/{client}/{server}".encode(), hashlib.sha256).hexdigest()

class Bridge:
    def __init__(self, binary, valid=True):
        private = json.loads(subprocess.check_output([binary, "--launch"], timeout=12))
        self.sock = socket.create_connection(("127.0.0.1", private["port"]), timeout=8)
        self.stream = self.sock.makefile("rb")
        nonce = secrets.token_hex(32)
        answer = self.request({"client": nonce})
        expected = digest(private["key"], "server", nonce, answer["server"])
        assert hmac.compare_digest(expected, answer["proof"])
        response = digest(private["key"], "client" if valid else "server", nonce, answer["server"])
        self.send({"proof": response})
        if valid:
            assert self.read() == {"ready": True}
        else:
            try:
                assert not self.stream.readline(1024)
            except ConnectionResetError:
                pass  # Windows can signal the rejected proof with a TCP reset.

    def read(self):
        return json.loads(self.stream.readline(800001))

    def send(self, value):
        self.sock.sendall(json.dumps(value).encode() + b"\n")

    def request(self, value):
        self.send(value)
        return self.read()

    def close(self):
        self.stream.close()
        self.sock.close()

if __name__ == "__main__":
    exe = str(Path(sys.argv[1]).resolve())
    Bridge(exe, valid=False).close()
    client = Bridge(exe)
    assert "revision" in client.request({"op": "state"})["state"]
    assert not client.request({"op": "approve", "revision": -1})["accepted"]
    client.close()
    print("Companion launch, mutual authentication, state and stale-action checks passed.")
