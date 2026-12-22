import { defineConfig, bindings, exports } from "cf/config";

const name = process.env.AGENT_KNOCK_WORKER_NAME || "agent-knock";
export default defineConfig({
  worker: {
    name,
    entrypoint: "./src/worker.mjs",
    compatibilityDate: "2026-12-16",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      RELAY: bindings.durableObject({ worker: name, exportName: "RelayLedger" }),
      ASSETS: bindings.assets(),
      AGENT_KNOCK_CONFIG: bindings.secret(),
    },
    exports: { RelayLedger: exports.durableObject({ storage: "sqlite" }) },
    assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: true },
    // Capability URL contains a credential. Never emit paths to customer logs.
    observability: {
      enabled: false,
      logs: { enabled: false, invocationLogs: false, persist: false, destinations: [] },
      traces: { enabled: false, persist: false, destinations: [] },
      issues: { enabled: false },
    },
    logpush: false,
  },
});
