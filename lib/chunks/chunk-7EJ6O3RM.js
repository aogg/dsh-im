import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
import{m as i,q as t,u as c}from"./chunk-KZBVN3PA.js";import{createRequire as s}from"node:module";var p=s(import.meta.url),o;function d(e,r){try{let n=r.resolve(`${e}/package.json`);return{version:r(n)?.version,require:s(n)}}catch{return}}function a(){if(!o){let e=d("qrcode",p),r=e&&d("pngjs",e.require);o=Object.freeze(i({dependencies:{qrcode:e?.version,pngjs:r?.version,zlib:process.versions.zlib}}).dependencies??{})}return o}function l(e){if(e?.name==="AbortError")return e;let r=t(e);return c(new Error("QR encoding failed",{cause:e}),"qr.encode",void 0,{qrEncoder:"qrcode",qrRenderer:"png",errorTypes:r.errors.map(n=>n.type),dependencies:a()})}export{l as a};
