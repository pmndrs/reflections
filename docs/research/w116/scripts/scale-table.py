# W116: python3 -I scale-table.py <scale.jsonl> -- per roughness and method: window mean radiance (sum) and profile peak as a
# share of the PT's, at each k, and how much the reflection grew from k = 1 (PT: x k when linear).
import json, sys
rows = [json.loads(l) for l in open(sys.argv[1]) if l.startswith('{')]
by = {}
for r in rows: by.setdefault(r['r'], {})[r['k']] = r
for rough, ks in sorted(by.items()):
    k0 = min(ks)
    methods = list(ks[k0]['m'])
    print(f"r {rough}: PT window mean " + ' / '.join(f"k{k} {ks[k]['pt']['sum']:.4g} (x{ks[k]['pt']['sum'] / ks[k0]['pt']['sum']:.2f})" for k in sorted(ks)))
    for m in methods:
        cells = []
        for k in sorted(ks):
            x = ks[k]['m'][m]
            grow = x['sum'] / ks[k0]['m'][m]['sum']
            cells.append(f"k{k}: sum {x['sumRatio']*100:.0f} % peak {x['peakRatio']*100:.0f} % (x{grow:.2f}{', clip ' + str(x['clip']) if x['clip'] else ''})")
        print(f"  {m:14s} " + ' | '.join(cells))
