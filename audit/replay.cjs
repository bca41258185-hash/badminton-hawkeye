const {create,push,clip}=require('../replay');
const assert=require('node:assert/strict');
for(const [opts,size] of [[{},61],[{capacity:12},12],[{maxBytes:80},5]]){
 let b=create(opts);
 for(let t=0;t<=10000;t+=100) b=push(b,{t,image:{data:new Uint8ClampedArray(16)}});
 assert.equal(b.size,size);
 assert.equal(b.bytes,size*16);
 const frames=clip(b,9800);
 assert.equal(frames.at(-1).t,10000);
 assert.equal(frames[0].t,Math.max(9300,10100-size*100));
}
console.log('PASS=12 FAIL=0');
