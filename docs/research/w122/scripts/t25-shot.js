// W122 (T25): one frame of examples/ssr (loop stopped, after 60 frames) saved as a PNG, for the on / off look.
P.stop();
await P.step(60);
const q = new URLSearchParams(location.search);
save(`t25-${q.get('scene')}-missEnv${q.get('missEnv') ?? 0}.png`, await P.shot());
return 1;
