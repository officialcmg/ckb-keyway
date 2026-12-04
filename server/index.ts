import { createServer } from "node:http";
import { nodeRequestHandler } from "../src/server/node-server.ts";
import { startLitCreditWatch } from "../src/server/lit-credit.ts";
import { startManagedKeyBackups } from "../src/server/managed-key-backup.ts";
import { startWatchtower } from "../src/server/watchtower.ts";

const port = Number(process.env.PORT ?? 3001);
const server = createServer(nodeRequestHandler());

server.listen(port, "0.0.0.0", () => console.log(`CKB KeyWay API listening on ${port}`));
// The browser-node watchtower (src/server/watchtower.ts) runs here when its fee key is configured.
const stopWatchtower = startWatchtower();
// Warns the operator before the Lit credit that every signature draws on runs out (src/server/lit-credit.ts).
const stopLitCreditWatch = startLitCreditWatch();
// Keeps a sealed copy of every hosted node's keys in the database (src/server/managed-key-backup.ts).
const stopManagedKeyBackups = startManagedKeyBackups();
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close();
    stopLitCreditWatch();
    stopManagedKeyBackups();
    void stopWatchtower().finally(() => process.exit(0));
  });
}
