import json, math, sys
src, out = sys.argv[1], sys.argv[2]
d = json.load(open(src))
K = math.cos(math.radians(46.5))
feats = d['features']
allpts = []
def rings(g):
    if g['type'] == 'Polygon': return g['coordinates']
    return [r for p in g['coordinates'] for r in p]
for f in feats:
    for r in rings(f['geometry']): allpts += r
minx = min(p[0] for p in allpts)*K; maxx = max(p[0] for p in allpts)*K
miny = min(-p[1] for p in allpts); maxy = max(-p[1] for p in allpts)
W = 1000; s = W/(maxx-minx); H = (maxy-miny)*s
def proj(p): return ((p[0]*K-minx)*s, (-p[1]-miny)*s)
def dp(pts, tol):
    if len(pts) < 3: return pts
    keep = [False]*len(pts); keep[0]=keep[-1]=True
    st=[(0,len(pts)-1)]
    while st:
        a,b=st.pop(); ax,ay=pts[a]; bx,by=pts[b]; dx,dy=bx-ax,by-ay; L=math.hypot(dx,dy) or 1e-9
        md,mi=0,-1
        for i in range(a+1,b):
            px,py=pts[i]; dd=abs(dy*(px-ax)-dx*(py-ay))/L if L>1e-9 else math.hypot(px-ax,py-ay)
            if dd>md: md,mi=dd,i
        if md>tol: keep[mi]=True; st+=[(a,mi),(mi,b)]
    return [p for p,k in zip(pts,keep) if k]
def path(g, tol, tf=lambda p:p):
    parts=[]
    for r in rings(g):
        pts=dp([tf(proj(p)) for p in r], tol)
        if len(pts)<4: continue
        q=[(round(x,1),round(y,1)) for x,y in pts]
        o='M'+' '.join(f'{x:g},{y:g}' for x,y in q[:-1])+'Z'
        parts.append(o)
    return ''.join(parts)
res = {f['properties']['code']: path(f['geometry'], 0.6) for f in feats}
# encart Paris + petite couronne
PC = ['75','92','93','94']
pc = [f for f in feats if f['properties']['code'] in PC]
pp = [proj(p) for f in pc for r in rings(f['geometry']) for p in r]
x0=min(p[0] for p in pp); x1=max(p[0] for p in pp); y0=min(p[1] for p in pp); y1=max(p[1] for p in pp)
box=200; sc=box/max(x1-x0,y1-y0); ox, oy = 20, 20
tf=lambda p: (ox+(p[0]-x0)*sc, oy+(p[1]-y0)*sc)
inset = {f['properties']['code']: path(f['geometry'], 0.25, tf) for f in pc}
js = ('// Contours simplifiés des départements (source : github.com/gregoiredavid/france-geojson, données IGN / Etalab, Licence Ouverte)\n'
      f'export const VIEWBOX = "0 0 {W} {round(H)}";\n'
      f'export const INSET = {{ x: {ox-6}, y: {oy-6}, w: {round((x1-x0)*sc)+12}, h: {round((y1-y0)*sc)+12} }};\n'
      'export const PATHS = ' + json.dumps(res, separators=(',',':')) + ';\n'
      'export const INSET_PATHS = ' + json.dumps(inset, separators=(',',':')) + ';\n')
open(out,'w').write(js); print(len(js), W, H)
