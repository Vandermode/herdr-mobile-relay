import { createHash, randomBytes } from "crypto";
import { connect } from "net";
import { run as runProcess } from "process";
import { appHome, window } from "herdr";

const validHex = x => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
const ascii = s => Array.from(s, c => c.charCodeAt(0));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
// RFC 2104. The native GPUI hash interface accepts JS byte arrays on all supported hosts.
export function proof(key, role, client, server) {
  const k = ascii(key);
  const message = ascii("herdr-remote/1/" + role + "/" + client + "/" + server);
  const inner = digest(k.map(x => x ^ 0x36).concat(message));
  return digest(k.map(x => x ^ 0x5c).concat(inner.match(/../g).map(b => parseInt(b, 16))));
}

export async function openBridge() {
  const windows = window()?.platform === "windows";
  const file = appHome() + (windows ? "/mods/remote-control/bin/herdr-remote-control.exe" : "/mods/remote-control/bin/herdr-remote-control");
  const result = await runProcess(file, ["--launch"]);
  if (result.code !== 0 || result.stdout.length > 250) throw Error("Companion failed to start.");
  const {port, key} = JSON.parse(result.stdout);
  if (!validHex(key) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid companion.");
  const sock = await connect("127.0.0.1", port);
  async function request(value) {
    await sock.write(JSON.stringify(value) + "\n");
    const parts = [];
    let size = 0;
    for (;;) {
      const part = await sock.read(16384);
      if (!part?.length || (size += part.length) > 800000) throw Error("Companion disconnected.");
      parts.push(part);
      const n = part.indexOf(10);
      if (n < 0) continue;
      if (n !== part.length - 1) throw Error("Invalid companion response.");
      const joined = new Uint8Array(size);
      let offset = 0;
      for (const p of parts) { joined.set(p, offset); offset += p.length; }
      // The native JS host provides decodeURIComponent but no TextDecoder.
      // Leave ASCII intact and percent-encode UTF-8 bytes and literal percents.
      const chunks = [];
      for (let i = 0; i < joined.length; i += 4096) {
        chunks.push(String.fromCharCode(...joined.subarray(i, i + 4096))
          .replace(/[%\x80-\xff]/g, c => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")));
      }
      return JSON.parse(decodeURIComponent(chunks.join("")));
    }
  }
  try {
    const client = hex(randomBytes(32));
    const hello = await request({client});
    if (!validHex(hello.server) || hello.proof !== proof(key, "server", client, hello.server))
      throw Error("Companion authentication failed.");
    const ready = await request({proof: proof(key,"client",client,hello.server)});
    if (ready.ready !== true) throw Error("Companion unavailable.");
    return {request, close: () => sock.close()};
  } catch (error) { sock.close(); throw error; }
}
