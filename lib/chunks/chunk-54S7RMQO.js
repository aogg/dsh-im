import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
var N="bot.thinking-cadence.set";function e(t){let n=typeof t=="string"&&t.trim()?Number(t.trim()):t;return typeof n!="number"||!Number.isFinite(n)||!Number.isInteger(n)?0:Math.min(60,Math.max(0,n))}function _(t){return t===!0}var I="bot.send-limit.set";function r(t){return Math.min(30,Math.max(1,Math.round(t)))}function E(t){let n=typeof t=="string"&&t.trim()?Number(t.trim()):t;return typeof n!="number"||!Number.isFinite(n)?15:r(n)}export{N as a,e as b,_ as c,I as d,E as e};
