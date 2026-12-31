import { startFakeLlm } from "./server.js";

const portIdx = process.argv.indexOf("--port");
const portArg = portIdx !== -1 ? Number(process.argv[portIdx + 1]) : undefined;
const server = await startFakeLlm({ port: Number.isFinite(portArg) ? portArg : 9339 });
console.log(`Fake LLM server listening on ${server.origin}`);

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
