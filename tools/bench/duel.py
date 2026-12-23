"""The same jobs for Duet's engine and for llama.cpp's llama-server: tokens a second in total while 1, 2 and 4 agents are busy,
and how fast a prompt of about 8,000 tokens is read.   python tools/bench/duel.py duet <port> | llama <port>
Run them in turns on the same card with the same model file; other programs that draw on the card change the numbers."""
import sys,json,time,threading,random,urllib.request as u
K,P=sys.argv[1],sys.argv[2]
T=['a Python class for an LRU cache with tests','a teenager-friendly text on how heat pumps work','a bash backup script with rotation','a comparison of PostgreSQL and SQLite','a short story about a lighthouse keeper','a REST API in Node with error handling','a study plan for linear algebra','a CSS grid landing page']
def ask(q,n):
    if K=='duet': url,b='/dmx/1/exchange',{"turns":[{"who":"owner","say":q}],"tune":{"heat":.6,"keep":20,"nucleus":.8,"span":n,"think":False},"flow":False}
    else: url,b='/v1/chat/completions',{"messages":[{"role":"user","content":q}],"temperature":.6,"top_k":20,"top_p":.8,"min_p":0,"max_tokens":n,"chat_template_kwargs":{"enable_thinking":False}}
    r=json.load(u.urlopen(u.Request(f'http://127.0.0.1:{P}{url}',json.dumps(b).encode(),{'content-type':'application/json'}),timeout=120))
    if K=='duet': return r['tally']['out'],r['tally']['in'],r['say']
    return r['usage']['completion_tokens'],r['usage']['prompt_tokens'],r['choices'][0]['message']['content']
ask('Write a poem about rain.',200)
res={}
for W,jobs in ((1,3),(2,4),(4,12)):
    k=iter(range(jobs)); L=threading.Lock(); done=[]
    def work():
        while True:
            with L: i=next(k,None)
            if i is None: return
            a=time.time(); n,_,_=ask(f'Write {T[i%8]}. Be thorough. (Version {i})',900); done.append((a,time.time(),n))
    t0=time.time(); th=[threading.Thread(target=work) for _ in range(W)]; [x.start() for x in th]; [x.join() for x in th]
    full=sorted(b for _,b,_ in done)[-W]                       # until the first agent runs out of work
    res[W]=round(sum(n*max(0,min(b,full)-a)/(b-a) for a,b,n in done)/(full-t0))
random.seed(int(time.time())); w=['river','stone','market','engine','window','garden','signal','winter','copper','ladder','music','harbor']
q=' '.join(random.choice(w) for _ in range(8000))+'\nHow many words are above, roughly? One number.'
t=time.time(); _,n,_=ask(q,1); res['reads']=round(n/(time.time()-t))
print(K,'agents 1/2/4 tok/s',res[1],res[2],res[4],'| reads',res['reads'],'tok/s of',n,'|',ask('What is 17*23? Only the number.',12)[2][:20],flush=True)
