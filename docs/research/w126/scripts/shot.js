// W126: a shot of the page after FRAMES frames (loop stopped). Prelude: TAG, optional FRAMES, SCENE (ssr), POSE, SETTINGS, VIEW.
if (typeof SCENE !== 'undefined' && P.load) await P.load(SCENE);
if (typeof POSE !== 'undefined') P.setPose(POSE);
if (typeof VIEW !== 'undefined') P.setView(VIEW);
const st = P.ssr?.settings ?? P.view?.ssr?.settings;
if (typeof SETTINGS !== 'undefined') Object.assign(st, SETTINGS);
P.stop?.();
await P.step(typeof FRAMES !== 'undefined' ? FRAMES : 30);
save('w126-' + TAG + '.png', await P.shot());
