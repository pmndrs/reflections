# W114: profile.js output -> per-config summary and the row profile side by side (values x1e4 linear luma).
# usage: python3 -I prof-table.py <drive output file>
import json, sys
t = open(sys.argv[1]).read()
r = json.loads(t[t.index('result ') + 7:].split('\n')[0])
for c in r:
    print(c['name'], 'win', c['win'], 'peak %', None if c['peakRatio'] is None else round(100 * c['peakRatio']), 'energy', c['energyRatio'], 'width x', c['ratio'])
print('row  PT  ' + '  '.join(c['name'] for c in r))
for rr in zip(*[c['rows'] for c in r]):
    print(rr[0][0], rr[0][1], *[x[2] for x in rr])
