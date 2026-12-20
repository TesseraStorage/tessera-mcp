#!/usr/bin/env node
import { startHostedServer } from "../lib/hosted-http.js";

startHostedServer().catch((err) => {
  console.error("tessera-mcp-http failed to start:", err);
  process.exit(1);
});
