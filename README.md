# CKB KeyWay

**Email sign-in, a CKB account and a Fiber node for every user of your React app.**

[![npm](https://img.shields.io/npm/v/@ckb-keyway/react)](https://www.npmjs.com/package/@ckb-keyway/react)
[![license](https://img.shields.io/npm/l/@ckb-keyway/react)](LICENSE)

[Website](https://ckbkeyway.dev) · [Documentation](https://docs.ckbkeyway.dev) · [Quickstart](https://docs.ckbkeyway.dev/quickstart) · [Demo wallet](https://ckbkeyway.dev/app) · [Developer console](https://ckbkeyway.dev/dashboard)

KeyWay is an embedded wallet for [CKB](https://www.nervos.org) and the [Fiber Network](https://www.fiber.world). Your users sign in with a code sent to their email. They get a CKB account that is the same on every device, and their own Fiber node for fast off-chain payments. You add one provider and a few hooks; there is no backend for you to run.

> KeyWay runs on **CKB testnet**. It has not been audited and is not ready for funds of real value.

## What your users get

- **Sign-in by emailed code.** No seed phrase, no browser extension, no wallet to install.
- **A CKB account that follows them.** The same address on every device, with a [CCC](https://github.com/ckb-devrel/ccc) signer for transactions and messages. Nothing is signed before the user sees it in an approval dialog.
- **Their own Fiber node.** Channels, invoices and routed payments. KeyWay hosts the node by default, so it stays online after the tab closes; it can also run in the page.
- **Limits they control.** A daily send limit, with an emailed code required above it.
- **A way out that doesn't depend on KeyWay.** A user can name an EVM wallet or a JoyID passkey as a backup that can move their funds through the [rescue page](https://ckbkeyway.dev/rescue), even if KeyWay is unavailable.

## Quickstart

Register your app in the [developer console](https://ckbkeyway.dev/dashboard), add the origins it runs on, and copy its app ID. The app ID is public, not a secret.

```bash
npm install @ckb-keyway/react
```

```tsx
import { KeyWayLoginButton, KeyWayProvider, useCkbWallet, useFiber } from "@ckb-keyway/react";

export function App() {
  return (
    <KeyWayProvider appId="keyway_..." appName="Acme Pay">
      <KeyWayLoginButton />
      <Wallet invoice="fibt1..." />
    </KeyWayProvider>
  );
}

function Wallet({ invoice }: { invoice: string }) {
  const account = useCkbWallet();
  const fiber = useFiber();
  if (!account.address) return null;

  return (
    <>
      <p>{account.address}</p>
      <button onClick={() => fiber.start()}>Start Fiber</button>
      <button onClick={() => fiber.openChannel({ fundingAmount: 500n * 100_000_000n })}>Open a channel</button>
      <button onClick={() => fiber.payInvoice(invoice)}>Pay</button>
    </>
  );
}
```

The [quickstart](https://docs.ckbkeyway.dev/quickstart) has the full setup for Next.js and Vite.

## What the SDK gives you

| | |
| --- | --- |
| `KeyWayProvider` | Sign-in, the account, the Fiber node and the approval dialogs, behind one provider |
| `KeyWayLoginButton`, `KeyWayFiberButton` | Ready-made buttons for sign-in and for starting Fiber |
| `useKeyWay()` | Whether the user is signed in, plus `login()` and `logout()` |
| `useCkbWallet()` | Address, balance, a CCC signer, and account recovery |
| `useFiber()` | The user's Fiber node: channels, invoices, payment estimates and payments |

`useFiber().node` exposes the node with Fiber's own method names, the same for a hosted and a browser node. Every dialog can be replaced with your own. See the [React SDK reference](https://docs.ckbkeyway.dev/react-sdk).

## How it works

- **The account key lives in [Lit Protocol](https://litprotocol.com)'s trusted hardware.** KeyWay's backend builds and checks each transaction, then asks a pinned Lit Action to sign it. KeyWay's Lit Actions never return the key to the browser or to the backend.
- **Each user has their own Fiber node.** A hosted node is a native Fiber process on KeyWay's servers, one per user. A browser node runs Fiber's WebAssembly build in the page and hands its state to the next device, encrypted, when the user logs out.
- **Channels are funded from the user's CKB account** and close back to it. After a force close, KeyWay claims the user's side and returns it to their address.

More in [Core concepts](https://docs.ckbkeyway.dev/core-concepts) and [Fiber node](https://docs.ckbkeyway.dev/fiber-node).

## Status

| | |
| --- | --- |
| Network | CKB testnet only |
| CKB channels and payments | Run end to end on testnet with hosted and browser nodes |
| Token channels (xUDT, including RUSD) | In preview |
| Mainnet | Not supported yet |

## Security

KeyWay is experimental and unaudited. The main things to know before you build on it:

- Whoever controls a user's email can sign in as them. Send limits and the emailed code above them reduce what a stolen session can move.
- KeyWay's backend is trusted to authorize signing with Lit. It never holds the account key. It does hold the keys of hosted Fiber nodes.
- Approval dialogs run in your app's page, and the session token is kept in your app's `localStorage`, so a script-injection bug in your app can act as the user within their limits.
- Account recovery uses Omnilock and KeyWay's own on-chain verifiers (`contracts/`), neither of which has a public audit.

The full model and the current limits are in [docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md). See also [Fiber node: key custody](https://docs.ckbkeyway.dev/fiber-node#key-custody) and [Account address & recovery](https://docs.ckbkeyway.dev/account-recovery).

## This repository

> [!IMPORTANT]
> **Before restarting, redeploying or moving the managed Fiber host**, follow the
> [restart runbook](docs/MANAGED-RESTART.md). A direct platform restart skips
> the channel checks. Keep one writer on the current data volume and verify
> recovery before resuming payments. Never roll channel state back with an old image.

| Path | What it is |
| --- | --- |
| `src/sdk` | The React SDK, published as [`@ckb-keyway/react`](https://www.npmjs.com/package/@ckb-keyway/react) |
| `src/server`, `server` | KeyWay's API: sign-in, signing, hosted nodes, backups and the watchtower |
| `managed-host` | The server that runs hosted Fiber nodes |
| `lit-actions` | The Lit Actions that hold and use the account key |
| `contracts` | On-chain verifiers for account recovery |
| `app` | The website, the demo wallet, the developer console and the rescue page |
| `docs-site` | The documentation at [docs.ckbkeyway.dev](https://docs.ckbkeyway.dev) |
| `research`, `docs` | Design notes, architecture and records of testnet runs |

Apps use the hosted KeyWay service through the SDK. Running your own copy of the backend is not supported yet.

## Development

You need Node.js 20 or newer, Postgres, a [Resend](https://resend.com) sender and a Lit account. Copy `.env.example` to `.env.local` and fill it in.

```bash
npm install
npm run migrate
npm run build:api && npm run api   # the API
npm run dev                        # the website and demo wallet, in another terminal
```

```bash
npm test             # unit tests
npm run typecheck
npm run build:package   # builds the npm package into dist/package
```

Releases are published to npm from a `v<version>` tag by `.github/workflows/publish.yml`.

## Built on

[Fiber](https://github.com/nervosnetwork/fiber) (`@nervosnetwork/fiber-js` 0.10.1) · [CCC](https://github.com/ckb-devrel/ccc) · [Lit Protocol](https://litprotocol.com) · [Fiber Pay](https://www.npmjs.com/package/@fiber-pay/sdk) · [Better Auth](https://www.better-auth.com) · [Resend](https://resend.com)

KeyWay is an independent project and is not affiliated with or endorsed by these projects.

## License

[MIT](LICENSE)
