const rules = require('../rules.js');
let pass = 0, fail = 0;
function check(actual, expected, label) {
  if (JSON.stringify(actual) === JSON.stringify(expected)) pass++;
  else { fail++; console.error('FAIL', label, actual, expected); }
}
for (const n of [0,1,2,15,20,21]) check(rules.serverCourtFromScore(n), n%2?'left':'right', n);
for (const match of ['singles','doubles']) {
  const single = match === 'singles';
  const side = single ? '單打邊線' : '雙打邊線';
  const lo = single ? .46 : 0, hi = single ? 5.64 : 6.1;
  const inside = '界內：在'+side+'內', edge = '界內：壓線算界內';
  for (const [x,y,reason] of [[5,3,inside],[5,.2,single?'出界：超過單打邊線':inside],
    [5,lo,edge],[5,hi+.02,edge],[0,3,edge],[13.42,3,edge],[-.03,3,'出界：超過底線'],
    [13.43,3,'出界：超過底線'],[5,lo-.021,'出界：超過'+side],[5,hi+.03,'出界：超過'+side]]) {
    const r = rules.judgeRally({x,y},match);
    check([r.verdict,r.reason],[reason.startsWith('界內')?'IN':'OUT',reason],[match,x,y]);
  }
  for (const [half,court,upper] of [['left','right',true],['left','left',false],
    ['right','right',false],['right','left',true]]) {
    const args = [match,half,court];
    const left = half === 'left', y = upper ? 1 : 5;
    check(rules.describeServeCourt(...args), {
      x0:left?8.68:single?0:.76, x1:left?(single?13.4:12.64):4.72,
      y0:upper?lo:3.05, y1:upper?3.05:hi
    },args);
    const ok = '發球成功：落在對角發球區';
    // 將右半場發球案例沿球網鏡射。
    for (const [x,py,reason] of [[10,y,ok],[8,6-y,'發球未過前發球線'],[3,y,'發球失誤：落在己方半場'],
      [10,6-y,'發球未落在對角發球區'],[3,lo-.1,'發球出界：超過'+side],
      [10,hi+.1,'發球出界：超過'+side],[13,y,single?ok:'發球超過雙打後發球線'],
      [8.66,3.05,ok],[8.68,upper?lo:hi,ok],[12.66,y,ok],[13.5,y,'發球出界：超過底線']]) {
      const r = rules.judgeServe({x:left?x:13.4-x,y:py},...args);
      check([r.verdict,r.reason,Number.isFinite(r.distToLine)],[reason===ok?'IN':'OUT',reason,true],[...args,x,py]);
    }
  }
}
console.log('PASS='+pass+' FAIL='+fail);
process.exitCode = fail ? 1 : 0;
