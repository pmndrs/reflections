"""W128: pixel parity of PNG pairs: px that differ, px off by more than 1, max |diff| (8-bit, any channel), mean.
python3 -I diff.py <dirA> <dirB> [names...]   (default: every PNG in dirA that dirB has too)"""
import os
import sys
import numpy as np
from PIL import Image

da, db, *names = sys.argv[1:]
names = names or sorted(n for n in os.listdir(da) if n.endswith('.png') and os.path.exists(os.path.join(db, n)))
for n in names:
    a = np.asarray(Image.open(os.path.join(da, n)).convert('RGB')).astype(np.int16)
    b = np.asarray(Image.open(os.path.join(db, n)).convert('RGB')).astype(np.int16)
    d = np.abs(a - b).max(axis=2)
    print(f'{n:44s} px {int((d > 0).sum()):8d} / {d.size}  >1: {int((d > 1).sum()):7d}  max {int(d.max()):3d}  mean {np.abs(a - b).mean():.5f}')
