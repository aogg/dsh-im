import { createRequire as __dshCreateRequire } from 'node:module';
import { dirname as __dshDirname } from 'node:path';
import { fileURLToPath as __dshFileURLToPath } from 'node:url';
const require = __dshCreateRequire(import.meta.url);
const __filename = __dshFileURLToPath(import.meta.url);
const __dirname = __dshDirname(__filename);
import{k as t}from"./chunk-FJFRA72Y.js";var a=Object.freeze({"state-read-failed":"\u65E0\u6CD5\u8BFB\u53D6 QQ \u672C\u5730\u72B6\u6001\uFF0C\u8BF7\u68C0\u67E5\u6570\u636E\u76EE\u5F55\u53CA\u8BBF\u95EE\u6743\u9650\u3002","state-backup-failed":"QQ \u672C\u5730\u72B6\u6001\u5DF2\u635F\u574F\uFF0C\u4F46\u65E0\u6CD5\u5907\u4EFD\uFF0C\u539F\u6587\u4EF6\u5DF2\u4FDD\u7559\u3002","state-write-failed":"\u65E0\u6CD5\u4FDD\u5B58 QQ \u672C\u5730\u72B6\u6001\uFF0C\u8BF7\u68C0\u67E5\u78C1\u76D8\u7A7A\u95F4\u53CA\u76EE\u5F55\u5199\u5165\u6743\u9650\u3002"});function c(e,r){return Object.assign(new Error("QQ state operation failed",{cause:r}),{code:e})}function n(e){return Object.hasOwn(a,e?.code??"")?{code:e.code,message:t(a[e.code])}:null}export{c as a,n as b};
