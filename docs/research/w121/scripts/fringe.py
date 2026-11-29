"""W121: D4303's fringe metric (W44): red px of the reflected sphere in facingMirrors 'left' that lie outside the
RT image's red silhouette, in the left mirror's sphere box. python3 fringe.py <dir> <tag> <names...> (the first
name is the RT reference)."""
import sys
import numpy as np
from PIL import Image

d, tag, ref, *names = sys.argv[1:]
box = (300, 280, 440, 400)  # the sphere's reflection in the left mirror (960x540)
def red(name):
    a = np.asarray(Image.open(f'{d}/{tag}-final-{name}.png').convert('RGB'), dtype=np.float32)[box[1]:box[3], box[0]:box[2]]
    r, g, b = a[..., 0], a[..., 1], a[..., 2]
    return (r > 40) & (r > 1.5 * g) & (r > 1.5 * b)
R = red(ref)
for n in names:
    m = red(n)
    print(f'{n}: red {int(m.sum())}, outside RT {int((m & ~R).sum())}, RT red missing {int((R & ~m).sum())} (RT red {int(R.sum())})')
