/**
 * Bundled by jsDelivr using Rollup v4.62.2 and esbuild v0.28.1.
 * Original file: /npm/@litertjs/wasm-utils@2.6.0/dist/index.js
 *
 * Do NOT use SRI with dynamically generated files! More information: https://www.jsdelivr.com/using-sri-with-dynamic-files
 */
async function i(t){if(typeof WorkerGlobalScope!="undefined"){const u=t.toString(),c=await (await fetch(u)).text();(0,eval)(c.split("self.location.href").join(JSON.stringify(u)))}else{const e=document.createElement("script");return e.src=t.toString(),e.crossOrigin="anonymous",new Promise((r,n)=>{e.addEventListener("load",()=>{r()},!1),e.addEventListener("error",o=>{n(o)},!1),document.body.appendChild(e)})}}var a=async(t,e,r,n,o)=>{if(e&&await i(e),!self.ModuleFactory)throw new Error("ModuleFactory not set.");if(r&&(await i(r),!self.ModuleFactory))throw new Error("ModuleFactory not set.");if(self.Module&&o){const l=self.Module;l.locateFile=o.locateFile,o.mainScriptUrlOrBlob&&(l.mainScriptUrlOrBlob=o.mainScriptUrlOrBlob)}const s=await self.ModuleFactory(self.Module||o);return self.ModuleFactory=self.Module=void 0,new t(s,n)};export{a as createWasmLib};
//# sourceMappingURL=/sm/87f00b55a934295f00edf211e46056bd8c6b159fe246922997fdfb7ed2755f16.map