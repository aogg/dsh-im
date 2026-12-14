import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
import{a as s,b as d,c as i}from"./chunk-2ZXTZX6V.js";import{k as n}from"./chunk-H2KREOK4.js";var f=Object.freeze({botPrefix:"discord",tokenRefPrefix:"DSH_DISCORD_BOT_TOKEN"});function u(e){return s(e,f)}function p(e){return d(e,n("Discord\u673A\u5668\u4EBA"))}var I=class extends i{constructor(r){super(r,{channel:"Discord",...f,normalizeBotExtension(t){if(t.ownerUserId==null)return{ownerUserId:null};let o=typeof t.ownerUserId=="string"?t.ownerUserId.trim():"";return!/^\d{5,30}$/.test(o)||o===t.platformId?.trim()?null:{ownerUserId:o}}})}save(r){return super.save({...r,ownerUserId:r?.ownerUserId===void 0?this.get(r?.botId)?.ownerUserId??null:r.ownerUserId})}};export{u as a,p as b,I as c};
