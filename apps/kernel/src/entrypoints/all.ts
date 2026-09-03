import { loadRuntimeConfig } from "../config/index.js";
import { startAll, startApi, startWorker } from "./start.js";

const config = loadRuntimeConfig();
switch (config.processMode) {
  case "api":
    await startApi(config);
    break;
  case "worker":
    await startWorker(config);
    break;
  case "all":
    await startAll(config);
    break;
}
