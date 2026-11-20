import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
var t=new WeakMap;function a(n,o,i){let e=new Error(n);return t.set(e,{reason:"invalid-config",field:o,issue:i}),e}function r(n,o){return n&&typeof n=="object"&&t.set(n,{...t.get(n),resource:o,...n instanceof SyntaxError?{reason:"invalid-json"}:{}}),n}function c(n){return t.get(n)}export{a,r as b,c};
