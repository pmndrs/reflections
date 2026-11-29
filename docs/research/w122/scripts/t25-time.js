// W122 (T25): GPU ms of three's render passes per frame (G-buffer, signal pass, composite, display; ?gpuTime), loop
// stopped, median of 60 frames: with and without ?missEnv= (the PMREM lookup in the signal pass and the composite).
P.stop();
await P.step(10);
return await P.renderTime(60);
