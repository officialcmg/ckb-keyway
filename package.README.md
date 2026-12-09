# @ckb-keyway/react

Email sign-in, a CKB account and a Fiber node for your users, behind one React provider.

- **Sign-in by emailed code.** No seed phrase and no browser extension.
- **A CKB account** that stays the same on every device, with a [CCC](https://github.com/ckb-devrel/ccc) signer for transactions and messages, and an approval dialog the user sees before anything is signed.
- **A Fiber node for each user**, hosted by KeyWay or running in the page: channels, invoices and routed payments.

It runs on **CKB testnet**. Fiber channels in CKB are supported; token channels are in preview.

## Install

```bash
npm install @ckb-keyway/react
```

You need React 18.2 or newer.

## Use

1. Register your application in the [KeyWay developer console](https://ckbkeyway.dev/dashboard) and add the exact origins it runs on, such as `http://localhost:3000`. You get an app ID; it is public, not a secret.
2. Render the provider above everything that uses KeyWay:

```tsx
"use client";

import { KeyWayProvider } from "@ckb-keyway/react";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <KeyWayProvider appId="keyway_..." appName="Acme Pay" theme="light">
      {children}
    </KeyWayProvider>
  );
}
```

3. Use the hooks:

```tsx
"use client";

import { KeyWayLoginButton, useCkbWallet, useFiber, useKeyWay } from "@ckb-keyway/react";

export function Wallet() {
  const { ready } = useKeyWay();
  const account = useCkbWallet();
  const fiber = useFiber();

  if (!ready) return <p>Loading login...</p>;

  return (
    <section>
      <KeyWayLoginButton />
      {account.address ? <p>CKB address: {account.address}</p> : null}
      {fiber.status === "running" ? <p>Fiber node running</p> : null}
      {account.status === "ready" && fiber.status !== "running" ? (
        <button disabled={fiber.status === "starting"} onClick={() => void fiber.start().catch(() => undefined)}>
          Start Fiber
        </button>
      ) : null}
    </section>
  );
}
```

The [quickstart](https://docs.ckbkeyway.dev/quickstart) walks through this step by step for Next.js and Vite, including the setup each framework needs.

## Documentation

- [Quickstart](https://docs.ckbkeyway.dev/quickstart)
- [React SDK reference](https://docs.ckbkeyway.dev/react-sdk)
- [Fiber payments](https://docs.ckbkeyway.dev/fiber-payments) and [the Fiber node](https://docs.ckbkeyway.dev/fiber-node)
- [The CCC signer](https://docs.ckbkeyway.dev/ccc-signer)
- [Troubleshooting](https://docs.ckbkeyway.dev/troubleshooting)

## License

MIT
