// W132: the bench's poses and the current camera (prelude: POSE)
P.setPose(typeof POSE !== 'undefined' ? POSE : 'hero');
return { poses: P.poses(), view: P.view(), fov: P.camera.fov };
