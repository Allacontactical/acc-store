const fs=require("fs");
const count=Object.keys(process.argv).length;
for(const path of process.argv.slice(2)){
 const input=JSON.parse(fs.readFileSync(path));
 const r=input.lighthouseResult||input;
 const a=r.audits||{}, d=k=>a[k]?.details?.items||[];
 const metrics=Object.fromEntries(["first-contentful-paint","largest-contentful-paint","total-blocking-time","cumulative-layout-shift","speed-index","total-byte-weight","server-response-time"].map(k=>[k,a[k]?.numericValue]));
 const scores=Object.fromEntries(Object.entries(r.categories||{}).map(([k,v])=>[k,Math.round(v.score*100)]));
 console.log("PERFORMANCE_RESULT",JSON.stringify({file:path,url:r.finalDisplayedUrl,version:r.lighthouseVersion,metrics,scores,
   breakdown:d("lcp-breakdown-insight").slice(0,3), discovery:d("lcp-discovery-insight").slice(0,3),
   lcp:d("largest-contentful-paint-element").slice(0,2), top:d("network-requests").sort((x,y)=>y.transferSize-x.transferSize).slice(0,8).map(x=>[x.url,x.transferSize]),
   imageEstimates:d("image-delivery-insight").slice(0,7).map(x=>[x.url,x.totalBytes,x.wastedBytes]), field:input.loadingExperience?.overall_category||null}));
}
