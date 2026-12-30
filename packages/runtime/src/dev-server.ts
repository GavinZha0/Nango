// Local development entry for the Nango Runtime Daemon (HTTP + WebSocket on 127.0.0.1:9310).
import { createRuntime } from "./create-runtime.js";

function readCliArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
}

const runtime = createRuntime({
  homeDir: readCliArg("--home-dir"),
  dataDir: readCliArg("--data-dir"),
  spaceDir: readCliArg("--space-dir"),
});

const portArg = readCliArg("--port");
const port = portArg ? Number(portArg) : undefined;
const info = await runtime.start(Number.isFinite(port) ? port : undefined);
console.log(
  `Nango Runtime listening on ${info.url} (workspace: ${runtime.spaceDir}, data: ${runtime.dataDir})`,
);

const shutdown = async () => {
  await runtime.stop();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
