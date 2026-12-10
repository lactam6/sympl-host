#!/usr/bin/env node
// The implementation is in lib/server-main.js. Keep this file because configs already registered with AI call it
import { runServer } from "./lib/server-main.js";

await runServer();
