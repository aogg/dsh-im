import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
var I=/^( {0,3})(`{3,}|~{3,})(.*)$/;function m(t,r){let n=Math.min(r,t.length),e=t.charCodeAt(n-1),l=t.charCodeAt(n);return e>=55296&&e<=56319&&l>=56320&&l<=57343&&(n-=1),Math.max(1,n)}function x(t){let r=t.endsWith("\r")?t.slice(0,-1):t,n=I.exec(r);return!n||n[2][0]==="`"&&n[3].includes("`")?null:{delimiter:n[2],info:n[3],indent:n[1].length}}function M(t,r){let n=/^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(t);return!!(n&&n[1][0]===r.delimiter[0]&&n[1].length>=r.delimiter.length)}function C(t,r){let n=0;for(let e of t.split(`
`)){let l=0;for(;l<3&&e[l]===" ";)l+=1;let o=0;for(;e[l+o]===r;)o+=1;n=Math.max(n,o)}return n}function _(t,r){let n="`".repeat(Math.max(3,C(t,"`")+1)),e="~".repeat(Math.max(3,C(t,"~")+1));return r.includes("`")?e:n.length<=e.length?n:e}function b(t,r){let n=0,e=0,l=r;for(;l>0&&n<t.length;){if(t[n]===" "){n+=1,e+=1,l-=1;continue}if(t[n]==="	"){let o=4-e%4;if(o<=l){n+=1,e+=o,l-=o;continue}return`${" ".repeat(o-l)}${t.slice(n+1)}`}break}return t.slice(n)}function D(t,r){return r===0?t:t.map(n=>b(n,r))}function p(t,r){if(t.length<=r)return[t];let n=[],e=t;for(;e.length>r;){let l=m(e,r),o=e.lastIndexOf(`
`,l-1);o>=0&&(l=o+1),n.push(e.slice(0,l)),e=e.slice(l)}return(e||n.length===0)&&n.push(e),n}function w(t,r,n){if(n<8)return p(t,n).map(i=>({markdown:i,plain:i}));let e=_(t,r),l=`${e}${r}`;l.length+e.length+2>=n&&(l=e);let o=n-l.length-e.length-2;return o<1?p(t,n).map(i=>({markdown:i,plain:i})):p(t,o).map(i=>({markdown:`${l}
${i}${i.endsWith(`
`)?"":`
`}${e}`,plain:i}))}function E(t,r,n){for(let e=r;e<t.length;){if(t[e]!=="`"){e+=1;continue}let l=e+1;for(;t[l]==="`";)l+=1;if(l-e===n)return!0;e=l}return!1}function $(t){let r=t.endsWith("\r")?t.slice(0,-1):t;if(r.startsWith("    ")||r.startsWith("	"))return null;let n=r.trim();if(!n)return null;let e=[],l="",o=0,i=0;for(let c=0;c<n.length;){let a=n[c];if(a==="\\"&&c+1<n.length){l+=n.slice(c,c+2),c+=2;continue}if(a==="`"){let d=c+1;for(;n[d]==="`";)d+=1;let s=d-c;i===s?i=0:i===0&&E(n,d,s)&&(i=s),l+=n.slice(c,d),c=d;continue}if(a==="|"&&i===0){e.push(l),l="",o+=1,c+=1;continue}l+=a,c+=1}return o===0?null:(e.push(l),e[0].trim()===""&&e.shift(),e.at(-1)?.trim()===""&&e.pop(),e.length>0?e:null)}function F(t,r){let n=$(t[r]),e=$(t[r+1]??"");return!n||!e||n.length!==e.length||!e.every(l=>/^\s*:?-+:?\s*$/.test(l))?null:{headerCells:n}}function U(t){let r=t.endsWith("\r")?t.slice(0,-1):t,n=r.replace(/^ {0,3}/,"");return x(r)||/^(?:#{1,6}(?:[ \t]+|$)|>|(?:[-+*]|\d{1,9}[.)])[ \t]+)/.test(n)?null:$(r)}function A(t,r){let n=t.join(`
`);if(t.length<2||!F(t,0))return w(n,"text",r);let e=`${t[0]}
${t[1]}`,l=t.slice(2);if(e.length>r||l.some(a=>`${e}
${a}`.length>r))return w(n,"text",r);let o=[],i=e,c=[];for(let a of l){let d=`${i}
${a}`;d.length>r?(o.push({markdown:i,plain:o.length===0?i:c.join(`
`)}),i=`${e}
${a}`,c=[a]):(i=d,c.push(a))}return o.push({markdown:i,plain:o.length===0?i:c.join(`
`)}),o}function N(t,r=4500){let n=typeof t=="string"?t:"",e=Number.isInteger(r)&&r>0?r:4500;if(n.length<=e)return n?[{markdown:n,plain:n}]:[];let l=n.replace(/\r\n?/g,`
`).split(`
`),o=[],i=null,c=()=>{i!==null&&(i.length>0&&o.push({markdown:i,plain:i}),i=null)},a=s=>{if(s.length<=e){if(i===null){i=s;return}let u=`${i}
${s}`;u.length>e?(i.length>0&&o.push({markdown:i,plain:i}),i=s):i=u;return}c();let h=s;for(;h.length>e;){let u=m(h,e),f=h.slice(0,u);o.push({markdown:f,plain:f}),h=h.slice(u)}i=h},d=s=>{let h=s;for(;h.length>e;){c();let u=m(h,e),f=h.slice(0,u);o.push({markdown:f,plain:f}),h=h.slice(u)}a(h)};for(let s=0;s<l.length;){let h=x(l[s]);if(h){c();let u=s+1;for(;u<l.length&&!M(l[u],h);)u+=1;let f=u<l.length,g=l.slice(s,f?u+1:l.length),k=g.join(`
`);if(k.length<=e)a(k);else{let L=g.slice(1,f?-1:void 0),T=D(L,h.indent).join(`
`);o.push(...w(T,h.info,e))}s=f?u+1:l.length;continue}if(F(l,s)){let u=s+2;for(;u<l.length&&U(l[u]);)u+=1;let f=l.slice(s,u),g=f.join(`
`);g.length<=e?a(g):(c(),o.push(...A(f,e))),s=u;continue}d(l[s]),s+=1}return c(),o.filter(({markdown:s,plain:h})=>s.length>0||h.length>0)}function j(t,r=4500){return N(t,r).map(({markdown:n})=>n)}export{N as a,j as b};
