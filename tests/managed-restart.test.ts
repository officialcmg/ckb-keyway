import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

test("private restart controls, public readiness, SIGTERM and recovery on the same disk", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "managed-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = String((probe.address() as AddressInfo).port);
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const volume = "disposable-test-volume";
  await writeFile(join(dir, ".volume-id"), volume);
  const call = (path: string, method = "GET", auth = false) => fetch("http://127.0.0.1:" + port + path,
    { method, headers: auth ? { Authorization: "Bearer restart-test" } : {} });
  async function launch() {
    const child = spawn(process.execPath, ["managed-host/index.mjs"], {
      env: { ...process.env, PORT: port, KEYWAY_MANAGED_HOST_TOKEN: "restart-test", FIBER_SECRET_KEY_PASSWORD: "test",
        KEYWAY_MANAGED_BACKUP_KEY: "11".repeat(32), KEYWAY_MANAGED_VOLUME_ID: volume, KEYWAY_MANAGED_DATA_DIR: dir },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    for (let i = 0; i < 100; i++) {
      if (await call("/healthz").then(r => r.ok, () => false)) return child;
      await delay(50);
    }
    throw new Error("host not ready");
  }
  const first = await launch();
  assert.deepEqual(await (await call("/healthz")).json(), { ready: true });
  assert.equal((await call("/readyz")).status, 401);
  assert.equal((await call("/restart/prepare", "POST")).status, 401);
  assert.equal((await call("/restart/prepare", "POST", true)).status, 200);
  assert.equal((await call("/healthz")).status, 503);
  assert.equal((await call("/inventory", "GET", true)).status, 503);
  assert.equal((await call("/restart/cancel", "POST", true)).status, 200);
  assert.equal((await call("/restart/prepare", "POST", true)).status, 200);
  const exited = once(first, "exit");
  first.kill("SIGTERM");
  assert.deepEqual(await exited, [0, null]);
  const second = await launch();
  assert.equal((await (await call("/restart", "GET", true)).json()).phase, "serving");
  const stopped = once(second, "exit");
  second.kill("SIGTERM");
  await stopped;
});
