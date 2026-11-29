import json, sys
# usage: kitsum.py file [region]
region = sys.argv[2] if len(sys.argv) > 2 else 'glossy'
for f in sys.argv[1].split(','):
    d = json.load(open(f))
    print(f, [c['label'] for c in d['configs']], d['methods'], d.get('spp'))
    base = {}
    sums = {}
    for r in d['results']:
        g = r['rows'].get(region)
        if not g: continue
        key = (r['scene'], r['pose'])
        mads = {k: v['mad'] for k, v in g.items() if isinstance(v, dict)}
        if r['config'] == d['configs'][0]['label']: base[key] = mads
        delta = {k: round(v - base.get(key, {}).get(k, v), 3) for k, v in mads.items()}
        for k, v in delta.items():
            s = sums.setdefault((r['config'], k), [0, 0, 0, 0])
            s[0] += v; s[1] += 1; s[2] += v < -0.05; s[3] += v > 0.05
        print(f"  {r['scene']:>14}@{r['pose']:<8} {r['config']:<16} px {g['px']:>7} pt {g['pt']:>7} " + ' '.join(f"{k} {v:7.3f} ({delta[k]:+.3f})" for k, v in mads.items()))
    for (c, k), s in sums.items():
        print(f"  mean delta {c:<16} {k:<14} {s[0]/max(s[1],1):+.3f} over {s[1]} views, better {s[2]} worse {s[3]}")
