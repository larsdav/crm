/**
 * The browser's "zod": the real library with its JIT turned off.
 *
 * zod 4 probes `new Function("")` while *defining* object schemas, and the
 * Content-Security-Policy (script-src without 'unsafe-eval') blocks it. zod
 * copes, but every probe is reported as a CSP violation. vite.config.ts
 * aliases "zod" to this module for the browser build, so the switch is set
 * before any schema module runs. (Workers already skip the probe.)
 */
import { config } from "zod/v4";

config({ jitless: true });

export * from "zod/v4";
