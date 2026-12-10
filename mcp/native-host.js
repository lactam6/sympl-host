#!/usr/bin/env node
// The implementation is in lib/native-host-main.js. Keep this file because already-registered wrappers call it
import { runNativeHost } from "./lib/native-host-main.js";

runNativeHost();
