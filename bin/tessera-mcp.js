#!/usr/bin/env node
import { startServer } from "../lib/server.js";

startServer().catch((err) => {
  console.error("tessera-mcp failed to start:", err);
  process.exit(1);
});
