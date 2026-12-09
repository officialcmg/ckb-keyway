import { defineConfig } from "tsup";

/**
 * What the SDK builds share. The scripts in package.json add the entry, the API target and the output folder.
 *
 * @fiber-pay/sdk's browser code is compiled into the SDK rather than left for the app's bundler to load from
 * node_modules. Its file holds `import("@nervosnetwork/fiber-js")`, fiber-pay's fallback for a node made without
 * a WASM factory. That package is an optional peer no install provides: fiber-pay asks for 0.9.x, KeyWay runs
 * Fiber 0.10.1, and npm refuses the two side by side under that name, which is why KeyWay installs the runtime as
 * keyway-fiber-runtime. An app's bundler following fiber-pay's file met an import it could not resolve, and
 * Vite's development server served a blank page.
 *
 * KeyWay always passes its own factory (fiber-wasm.ts), the one place that loads the runtime, so the fallback
 * never runs. Here it is compiled to an empty module: the built file imports only what the package installs.
 * One file, so the empty module isn't split into a second one.
 */
export default defineConfig({
  noExternal: [/^@fiber-pay\/sdk(\/|$)/],
  splitting: false,
  esbuildPlugins: [{
    name: "no-default-fiber-runtime",
    setup(build) {
      build.onResolve({ filter: /^@nervosnetwork\/fiber-js$/ }, (args) => ({ path: args.path, namespace: "no-default-fiber-runtime" }));
      build.onLoad({ filter: /.*/, namespace: "no-default-fiber-runtime" }, () => ({ contents: "export {};", loader: "js" }));
    },
  }],
});
