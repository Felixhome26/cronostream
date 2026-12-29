// End-to-end check that the media server answers every picture when many are
// asked for at once, the way the webview does it: a handful of connections
// that stay open and are used again. Same build and setup as csp-check.mjs:
//   xvfb-run -a node scripts/e2e/media-server-check.mjs [--binary <path>] [--port <n>] [--keep]
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { photo, runCheck } from "./harness.mjs";
import { python } from "./system.mjs";

await runCheck("media-server", async (app) => {
  const { s, check, work } = app;
  const { path } = await app.stream("Bilder", [photo(join(work, "quellen", "a.jpg"), "red", new Date(2015, 1, 1), "640x480")]);
  const { port, token } = await s.invoke("get_media_server_info");
  const picture = app.rows(path, "SELECT stored_path FROM items")[0].stored_path;
  const url = `http://127.0.0.1:${port}/file?token=${token}&path=${encodeURIComponent(picture)}`;

  // Each round: six connections opened in the same moment, then left open and
  // idle, as the webview does. The pause before lets the server drop back to
  // its resting number of threads, as after a quiet moment in the app. An
  // answer takes milliseconds; one missing after three seconds is stuck.
  const rounds = 9;
  const burst = `
import select, socket, sys, time
port, target = int(sys.argv[1]), sys.argv[2]
for _ in range(${rounds}):
    time.sleep(5.4)
    socks = [socket.socket() for _ in range(6)]
    for s in socks: s.setblocking(False)
    for s in socks: s.connect_ex(("127.0.0.1", port))
    start = time.time(); waiting = set(socks); slow = 0
    for s in socks:
        select.select([], [s], [], 2)
        s.send(f"GET {target} HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n".encode())
    while waiting and time.time() - start < 3:
        for s in select.select(list(waiting), [], [], 0.2)[0]:
            s.recv(200000); waiting.discard(s); slow = time.time() - start
    print(len(waiting), round(slow * 1000))
    for s in socks: s.close()
`;
  const { pathname, search } = new URL(url);
  const lines = execFileSync(python, ["-I", "-c", burst, String(port), pathname + search], { encoding: "utf8" }).trim().split("\n").map((l) => l.split(" ").map(Number));
  const stuck = lines.reduce((sum, [n]) => sum + n, 0);
  const badRounds = lines.filter(([n]) => n > 0).length;
  const slowest = Math.max(...lines.map(([, ms]) => ms));
  check(`${rounds} mal sechs Bilder gleichzeitig: jedes wird ausgeliefert`, stuck === 0, `${stuck} von ${rounds * 6} blieben hängen, in ${badRounds} Runden; langsamste Antwort sonst ${slowest} ms`);
});
