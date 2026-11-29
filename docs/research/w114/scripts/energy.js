// W114: the reflection region's linear mean (raw signal and denoised, metrics.energy) on the page as loaded, for
// normalising the flicker metrics of a scene whose reflection the change brightens. Prelude: optional FRAMES.
const e = await P.metrics.energy({ frames: typeof FRAMES !== 'undefined' ? FRAMES : 32 });
return e;
