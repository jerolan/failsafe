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
for name,a,b in [('random','gh2f81','k5hm34'),('split id','R2D2-H1N1','ab32-bwX4'),('quoted','name="foo"','name="bar"'),('boolean','ok=true','ok=false'),('signed','-123','42'),('trace','00-'+'a'*32+'-'+'c'*16+'-01','00-'+'b'*32+'-'+'d'*16+'-00')]:
    pair(name,dict(message=a),dict(message=b))
for variable in ['value','raw_value']:
    pair('normalized '+variable,*[error('python',[],value='count '+x,fingerprint=['{{ '+variable+' }}']) for x in ['42','10']])
for name,lang,fields in [
    ('java lambda','java',[dict(function='lambda$foo$'+x) for x in '12']),
    ('reflect','java',[dict(module='sun.reflect.GeneratedMethodAccessor'+x) for x in '12']),
    ('block','ruby',[dict(function='block in '+x) for x in 'ab']),
    ('anonymous','php',[dict(function='[Anonymous '+x+']') for x in 'ab']),
    ('raw','csharp',[dict(function=x,raw_function='DoWork') for x in 'ab']),
    ('source map','javascript',[dict(function=x,context_line='go()',data=dict(sourcemap='bundle.map')) for x in 'ab']),
    ('native','javascript',[dict(function=x,abs_path='[native code]') for x in 'ab']),
    ('basename','python',[dict(filename=x) for x in ['/foo/A.py','/bar/a.py']]),
]: pair(name,*[error(lang,[dict(f,**field)]) for field in fields])
def grouped(types,version='2.1'):
    children = [dict(type=k,value='x',mechanism=dict(type='generic',exception_id=i+1,parent_id=0)) for i,k in enumerate(types)]
    root = dict(type='ExceptionGroup',value='many',mechanism=dict(type='generic',exception_id=0,is_exception_group=True))
    return dict(platform='python',sdk=dict(name='sentry.python',version=version),exception=dict(values=children+[root]))
pair('exception group',grouped(['A','A']),error('python',[],'A','x'))
pair('siblings',grouped(['A','B','A']),grouped(['B','A']))
pair('python three',grouped(['A','A'],'3.1'),error('python',[],'A','x'))
pair('thread priority',*[dict(platform='python',threads=dict(values=[dict(current=True,stacktrace=dict(frames=[dict(f,function=x)])),dict(crashed=True,stacktrace=dict(frames=[f]))]),message=x) for x in 'ab'])
pair('template stack',*[dict(platform='python',template=dict(filename='page.html',lineno=4,context_line='submit()'),message=x) for x in 'ab'])
pair('ns error',*[dict(platform='cocoa',exception=dict(values=[dict(type='Fault',value=x,mechanism=dict(type='generic',meta=dict(ns_error=dict(domain='shop',code=7))))])) for x in 'ab'])
pair('hybrid library',*[error('node',[f,dict(f,function=x,in_app=False)],fingerprint=['{{ default }}','orders']) for x in 'ab'])
pair('exception before thread',*[dict(error('go',[]),threads=dict(values=[dict(crashed=True,stacktrace=dict(frames=[dict(f,function=x)]))])) for x in 'ab'])
pair('standalone',*[dict(platform='python',stacktrace=dict(frames=[dict(f,function=x)])) for x in 'ab'])
pair('underscores',*[dict(message='Could not read account_'+x+'.txt') for x in ['12','42']])
pair('empty synthetic',*[dict(platform='python',message=x,exception=dict(values=[dict(type='Error',mechanism=dict(type='generic',synthetic=True))])) for x in 'ab'])
def wrappers(module, wrapper, diagnostic):
    cause = dict(type='Fault',value='expired',mechanism=dict(type='generic',exception_id=int(not diagnostic)))
    outer = dict(type=wrapper,module=module,value='unexpected',mechanism=dict(type='generic',exception_id=int(diagnostic)))
    child,root = (outer,cause) if diagnostic else (cause,outer)
    child['mechanism']['parent_id'] = 0
    return dict(platform='java',exception=dict(values=[child,root]))
pair('rx wrapper',*[wrappers('io.reactivex.rxjava3.exceptions',x,False) for x in ['UndeliverableException','CompositeException']])
pair('diagnostics',wrappers('kotlinx.coroutines.internal','DiagnosticCoroutineContextException',True),wrappers('androidx.compose.runtime.tooling','DiagnosticComposeException',True))
pair('two lines',*[dict(message='Checkout\nfailed\n'+x) for x in ['tax','freight']])
pair('chain',*[dict(platform='python',exception=dict(values=[dict(type=x,value='expired'),dict(type='Fault',value='failed')])) for x in ['Timeout','Abort']])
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
