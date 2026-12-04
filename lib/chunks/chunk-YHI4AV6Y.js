import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
var o="bot.enabled.set";function r(e){return!!e&&typeof e=="object"&&e.enabled===!1}function i(e){return r(e)?{enabled:!1}:{}}function f(e){if(!e||typeof e!="object"||Array.isArray(e))return!1;let t=Object.keys(e);return t.length===0||t.some(n=>n!=="botId"&&n!=="enabled")?!1:typeof e.botId=="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(e.botId)&&typeof e.enabled=="boolean"}export{o as a,r as b,i as c,f as d};
