(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HawkRules = factory();
})(typeof window === 'undefined' ? globalThis : window, function () {
  'use strict';
  const LINE_TOL = 0.02;
  const EPS = 1e-9;
  const serverCourtFromScore = score => score % 2 === 0 ? 'right' : 'left';
  const side = mode => mode === 'singles' ? '單打邊線' : '雙打邊線';

  function bounds(mode) {
    return mode === 'singles'
      ? {x0: 0, x1: 13.4, y0: 0.46, y1: 5.64}
      : {x0: 0, x1: 13.4, y0: 0, y1: 6.1};
  }

  function describeServeCourt(mode, serverHalf, serverCourt) {
    const rect = bounds(mode);
    const facesRight = serverHalf === 'left';
    const doubles = mode === 'doubles';
    rect.x0 = facesRight ? 8.68 : doubles ? 0.76 : 0;
    rect.x1 = facesRight ? doubles ? 12.64 : 13.4 : 4.72;
    // 面向右且站右區，或面向左且站左區，目標都在上方。
    if (facesRight === (serverCourt === 'right')) rect.y1 = 3.05;
    else rect.y0 = 3.05;
    return rect;
  }

  // 沿用畫面上的帶正負號距離，負值表示超出矩形。
  function margin({x,y}, {x0,x1,y0,y1}) {
    return Math.min(x-x0, x1-x, y-y0, y1-y);
  }
  const outside = distance => distance < -LINE_TOL - EPS;
  function exceeded({x,y}, mode) {
    const b = bounds(mode);
    if (outside(Math.min(y-b.y0, b.y1-y))) return side(mode);
    if (outside(Math.min(x, b.x1-x))) return '底線';
  }

  function judgeRally(point, mode) {
    const distToLine = margin(point, bounds(mode));
    const line = exceeded(point, mode);
    if (line) return {verdict:'OUT', reason:'出界：超過'+line, distToLine};
    const reason = distToLine <= LINE_TOL + EPS ? '界內：壓線算界內' : '界內：在'+side(mode)+'內';
    return {verdict:'IN', reason, distToLine};
  }

  function judgeServe(point, mode, serverHalf, serverCourt) {
    const rect = describeServeCourt(mode, serverHalf, serverCourt);
    const distToLine = margin(point, rect);
    const fail = reason => ({verdict:'OUT', reason, distToLine});
    const line = exceeded(point, mode);
    if (line) return fail('發球出界：超過'+line);
    const right = serverHalf === 'left';
    const {x} = point;
    if (right ? x < 6.7 : x > 6.7) return fail('發球失誤：落在己方半場');
    if (outside(right ? x-rect.x0 : rect.x1-x)) return fail('發球未過前發球線');
    if (outside(right ? rect.x1-x : x-rect.x0)) return fail('發球超過雙打後發球線');
    if (outside(distToLine)) return fail('發球未落在對角發球區');
    return {verdict:'IN', reason:'發球成功：落在對角發球區', distToLine};
  }
  return {LINE_TOL, judgeRally, judgeServe, describeServeCourt, serverCourtFromScore};
});
