/**
 * Turn off zod's JIT. It compiles parsers with new Function(), which the Content-Security-Policy
 * (script-src without 'unsafe-eval') blocks; zod falls back on its own, but its probe is still
 * reported as a CSP violation. Import this before any module that creates zod schemas.
 */
import { config } from "zod";

config({ jitless: true });
