"""Run python3 record.py here with Docker and the pinned Sentry image cached.
Only compare equality of hashes, never their encoding. Each pair is isolated.
"""
import json, subprocess

cases = {}
def pair(name, a, b):
    assert name not in cases
    cases[name] = [a,b]

def error(platform, frames, kind='Fault', value='late', **extra):
    exc = dict(type=kind, value=value)
    if frames:
        exc['stacktrace'] = dict(frames=frames)
    return dict(platform=platform, exception=dict(values=[exc]), **extra)

for lang, ext in zip('python javascript node go java ruby php csharp'.split(), 'py js js go java rb php cs'.split()):
    f = dict(filename='/shop/orders.'+ext, function='charge', in_app=True, context_line='submit(order)', lineno=8)
    lib = dict(filename='queue.'+ext, function='dispatch', in_app=False)
    def event(*frames, **kw): return error(lang, frames, **kw)
    base = event(f,lib)
    for name, other in {
        'value': event(f,lib,value='urgent'), 'transaction': event(f,lib,transaction='POST /cart'),
        'line': event(dict(f,lineno=12),lib), 'code': event(dict(f,context_line='cancel(order)'),lib),
        'type': event(f,lib,kind='Abort'), 'caller': event(dict(f,function='refund'),lib),
        'library': event(f,dict(lib,function='invoke')), 'classification': event(f,dict(lib,in_app=True)),
        'recursion': event(f,f,lib), 'system': event(dict(f,in_app=False),lib),
    }.items(): pair(lang+' '+name,base,other)

for name,a,b in [
    ('number','34','19'),('price','12.50','4.01'),('ip','10.2.3.4','172.16.0.1'),
    ('ipv6','2001:db8::1','fe80::af'),('email','a@example.org','ops@shop.com'),
    ('url','https://foo.io/path','http://example.org/other'),('host','one.example.org','two.example.com'),
    ('date','2025-09-15','2024-01-01'),('uuid','f07bad52-5f17-4dc7-a03a-372bc6c49d55','ed8300af-8b61-484a-b0bc-e6b1000ffb20'),
    ('mac','00:1a:22:33:44:55','aa:bb:cc:dd:ee:ff'),('duration','300ms','8s'),('pointer','0x721aaa','0xabc123'),
    ('words','apple','banana'),('sha','a'*40,'b'*40),('digest','a'*32,'c'*32),('git','a23bcc4','deff123'),
]: pair(name,dict(message='Failed: '+a),dict(message='Failed: '+b))
pair('empty',{},dict(level='warning'))
pair('template',*[dict(logentry=dict(message='Missing %s',formatted='Missing '+x)) for x in ['credit','tax']])
pair('without stack',*[error('python',[],value='id '+n) for n in ['123','900']])
f = dict(filename='/app.js',function='run',in_app=True)
for key,expected in [('type','Fault'),('value','late'),('transaction','/orders'),('function','run'),('filename','/app.js')]:
    pair('variable '+key,*[error('javascript',[f],transaction='/orders',fingerprint=[x]) for x in ['{{ '+key+' }}',expected]])
pair('hybrid',*[error('javascript',[f],fingerprint=['{{ default }}',x]) for x in ['a','b']])
pair('vendor',*[error('node',[f,dict(f,filename='/node_modules/queue/index.js',function=x)]) for x in ['wait','go']])
pair('minified',*[error('javascript',[dict(f,function=x+'.run')]) for x in ['a','b']])
pair('chunk',*[error('javascript',[dict(f,function=x)],'ChunkLoadError',x) for x in ['a','b']])
pair('thread',*[dict(platform='python',threads=dict(values=[dict(crashed=True,stacktrace=dict(frames=[f]))]),message=x) for x in ['a','b']])
pair('synthetic',*[dict(platform='javascript',exception=dict(values=[dict(type=x,value=x,mechanism=dict(type='generic',synthetic=True),stacktrace=dict(frames=[f]))])) for x in ['a','b']])
lines = ''.join(json.dumps([name+str(i),event])+'\n' for name,events in cases.items() for i,event in enumerate(events))
answers = dict(map(json.loads,subprocess.check_output(['./run.sh'],input=lines,text=True).splitlines()))
rows = []
for name,events in cases.items():
    a,b = [answers[name+str(i)] for i in range(2)]
    same = bool(set(a['hashes']) & set(b['hashes']))
    for result in [a,b]:
        result.pop('hashes')
        result['variants'] = sorted(result['variants'])
    rows.append(dict(name=name,events=events,same=same,answers=[a,b]))
with open('../sentry.json','w') as out:
    json.dump(rows,out,indent=2)
    out.write('\n')
