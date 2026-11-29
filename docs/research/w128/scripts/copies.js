// W128 (T46): the adapter's former per-frame copies timed alone (`__p.copyTimes(N)`), after WARM frames. Prelude: N, WARM.
const n = typeof N !== 'undefined' ? N : 40, warm = typeof WARM !== 'undefined' ? WARM : 20;
P.stop();
await P.step(warm);
return await P.copyTimes(n);
