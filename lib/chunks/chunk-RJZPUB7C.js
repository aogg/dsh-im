import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
import{posix as u,win32 as m}from"node:path";var b=22;function c(s){return String(s??"").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu," ").replace(/\s+/gu," ").trim()}function x(s,l={}){let a=s.map(e=>{let n=/^[a-z]:[\\/]|^\\\\/iu.test(e)?m:u,t=n.normalize(e),r=c(n.basename(t)||n.parse(t).root),o=typeof l[e]=="string"&&c(l[e])||r;return{api:n,base:o,label:o,parent:n.dirname(t),context:o===r?"":n.basename(t)}}),i=()=>{let e=new Map;for(let{label:n}of a)e.set(n,(e.get(n)??0)+1);return e};for(;;){let e=i(),n=!1;for(let t of a){if(e.get(t.label)<2||t.parent===null)continue;let{api:r,parent:o}=t;t.context=r.join(r.basename(o)||o,t.context),t.label=`${t.base} \xB7 ${c(t.context)}`;let p=r.dirname(o);t.parent=p===o?null:p,n=!0}if(!n)break}for(let e of a){let n=Array.from(e.label);n.length>b&&(e.label=`${n.slice(0,11).join("")}\u2026${n.slice(-10).join("")}`)}let f=i();return a.map(({label:e})=>({label:e,numbered:f.get(e)>1}))}export{x as a};
