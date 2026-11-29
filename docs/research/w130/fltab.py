import json, sys
# compact table: scene x config, orbit std (mean of runs) delta % and drift delta %, speckle, for region
d = json.load(open(sys.argv[1]))
region = sys.argv[2] if len(sys.argv) > 2 else 'reflection'
rows = {}
cfgs = []
for r in d['results']:
    v = (r.get('regions') or {}).get(region)
    if not v: continue
    o = (v['orbitStd'] + v['orbitStd2']) / 2 if v.get('orbitStd2') is not None else v['orbitStd']
    dr = (v['drift'] + v['drift2']) / 2 if v.get('drift2') is not None else v['drift']
    rows.setdefault(r['scene'], {})[r['config']] = (o, dr, v['speckle'])
    if r['config'] not in cfgs: cfgs.append(r['config'])
print(f"{'scene':<42}" + ''.join(f"{c:>34}" for c in cfgs))
for s, m in rows.items():
    b = m.get(cfgs[0])
    line = f"{s:<42}"
    for c in cfgs:
        if c not in m: line += f"{'-':>34}"; continue
        o, dr, sp = m[c]
        line += f"{o:8.4f} ({100*(o/b[0]-1):+6.1f}%) dr {100*(dr/b[1]-1):+6.1f}% sp {sp:.3f}"
    print(line)
