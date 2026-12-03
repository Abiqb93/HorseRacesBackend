"""Additional evidence for the horse AI report; fixed trusted upstreams only."""
import re
import statistics
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from urllib.parse import quote
import requests

API = "https://horseracesbackend-production.up.railway.app"
RTV = "https://www.blandfordbloodstock.tech/data/rtv"
MAX_RUNS = 14

def norm(v):
    return re.sub(r'[^A-Z0-9 ]','', re.sub(r'\([A-Z]{2,3}\)', '', str(v or '').upper())).strip()

def code(v):
    return str(v or '').lstrip('0')

def num(v):
    try:
        f=float(v)
        return f if -1e10 < f < 1e10 else None
    except (ValueError,TypeError): return None

def pick(row, fields):
    return {k:row[k] for k in fields if k in row and row[k] is not None and row[k] != ''}

def get_json(url):
    response=requests.get(url,timeout=(4,12),allow_redirects=False)
    response.raise_for_status()
    return response.json()

def sex(v):
    return {'f':'female','filly':'female','mare':'female','m':'female','c':'male','colt':'male','h':'male','horse':'male','g':'male','gelding':'male','male':'male','female':'female'}.get(str(v or '').lower())

def sale_kind(v):
    v=str(v or '').lower()
    if 'foal' in v: return 'foal'
    if 'yearling' in v: return 'yearling'
    if 'two' in v or '2yo' in v: return '2yo'
    if 'brood' in v or 'breeding' in v: return 'breeding'
    if 'training' in v: return 'hit'
    return v

def sale_name(v):
    return re.sub(r'\b(?:sale|sales|\d{4})\b','',str(v or '').lower()).replace('foals','foal').strip()

def combine_sales(tf,lots,h):
    result=[]
    for r in tf:
        if code(r.get('horseCode'))!=code(h.get('horseCode')): continue
        result.append(dict(sale=r.get('saleNameLong'),year=str(r.get('saleDate') or '')[:4],date=r.get('saleDate'),kind=sale_kind(r.get('horseSaleTypeDescription')),price=r.get('salePrice'),currency=r.get('currencyCode'),sources=['Timeform']))
    for r in lots:
        if not (h.get('sireName') and h.get('foalingDate') and sex(h.get('horseGender'))): continue
        if norm(r.get('sire'))!=norm(h['sireName']) or str(r.get('foaled') or '')[:4]!=str(h['foalingDate'])[:4] or sex(r.get('sex'))!=sex(h['horseGender']): continue
        item=dict(sale=r.get('sale'),year=str(r.get('year') or ''),kind=sale_kind(r.get('type')),price=r.get('price'),currency=r.get('currency'),status=r.get('status'),lot=r.get('lot'),vendor=r.get('vendor'),buyer=r.get('buyer'),sources=['Auction lots'],identity='pedigree/year/sex match')
        matches=[s for s in result if s['year']==item['year'] and sale_name(s['sale'])==sale_name(item['sale']) and s['kind']==item['kind'] and num(s['price']) is not None and num(s['price'])==num(item['price']) and str(s['currency']).upper()==str(item['currency']).upper()]
        if len(matches)==1:
            matches[0].update({k:v for k,v in item.items() if k in ('lot','status','vendor','buyer') and v is not None})
            matches[0]['sources']=['Timeform','Auction lots']
        else: result.append(item)
    return sorted(result,key=lambda r:(r['year'],str(r.get('date') or ''),str(r['sale'])))

def collect(data, fetch=get_json):
    h=data['horse']; name=norm(h.get('horseName')); raw_name=str(h.get('horseName') or '').strip(); enc=quote(raw_name,safe=''); hc=str(h.get('horseCode') or '').zfill(12)
    coverage={}; failures=[]
    urls={'local_results':f'{API}/api/APIData_Table2/horse?horseName={enc}&limit=200','racing_tv':f'{API}/api/racingtv/{quote(raw_name.lower(),safe="")}','entries':f'{API}/api/RacesAndEntries/horse/{enc}','sales_timeform':f'{API}/api/horse-sales?horseCode={quote(hc,safe="")}','live_index':f'{RTV}/horses.json','historic_index':f'{RTV}/history/horses.json'}
    if h.get('damName'): urls['sales_auction']=f'{API}/api/sales/dam/{quote(str(h["damName"]),safe="")}'
    else: coverage['sales_auction']={'status':'identity unavailable','count':0}
    def safe(pair):
        k,u=pair
        try:
            v=fetch(u)
            if not isinstance(v,dict): raise ValueError('invalid format')
            return k,v,None
        except Exception as exc: return k,None,type(exc).__name__
    with ThreadPoolExecutor(max_workers=6) as pool: responses=list(pool.map(safe,urls.items()))
    raw={}
    for k,v,e in responses:
        raw[k]=v or {}
        coverage[k]={'status':'unavailable' if e else 'retrieved','count':0}
        if e: failures.append(k)
    def rows(k,field):
        v=raw.get(k,{}).get(field)
        if not isinstance(v,list):
            if coverage.get(k,{}).get('status')=='retrieved': coverage[k]['status']='unexpected response'
            return []
        return [r for r in v if isinstance(r,dict)]
    original=rows('local_results','data')
    local=[r for r in original if code(r.get('horseCode')) and code(r.get('horseCode'))==code(hc)]
    # Never merge same-name horses. If an ID is absent, require matching DOB and pedigree.
    local += [r for r in original if not code(r.get('horseCode')) and h.get('foalingDate') and h.get('sireName') and h.get('damName') and str(r.get('foalingDate') or '')[:10]==str(h['foalingDate'])[:10] and norm(r.get('sireName'))==norm(h['sireName']) and norm(r.get('damName'))==norm(h['damName'])]
    coverage['local_results'].update(count=len(local),excluded=len(original)-len(local),truncated=bool(raw.get('local_results',{}).get('page',{}).get('hasMore')))
    def track(v): return re.sub(r'[^a-z0-9]+','-',str(v or '').lower()).strip('-')
    confirmed={(str(r.get('meetingDate') or '')[:10],track(r.get('courseName'))) for r in local+data.get('performances',[]) if r.get('meetingDate') and r.get('courseName') and (num(r.get('positionOfficial')) or 0)>0}
    def match_run(d,c):
        t=track(c)
        return bool(t and any(d==day and (t==course or t.startswith(course+'-') or course.startswith(t+'-')) for day,course in confirmed))
    entries_raw=rows('entries','data')
    entries=[]
    for r in entries_raw:
        if norm(r.get('Horse'))!=name: continue
        if h.get('horseAge') and num(r.get('Age')) is not None and num(r.get('Age'))!=num(h['horseAge']): continue
        if sex(r.get('Sex')) and sex(h.get('horseGender')) and sex(r.get('Sex'))!=sex(h.get('horseGender')): continue
        try: date=datetime.strptime(re.sub(r'\s+',' ',str(r.get('FixtureDate')).strip()),'%A %d %B %Y').date()
        except ValueError: continue
        if date < datetime.now(timezone.utc).date(): continue
        entries.append(pick(r,['RaceID','FixtureDate','RaceTime','RaceTitle','Distance','Entries','Rating','Weight','Trainer','Rider','AgeGroup','Prize','Course','CourseName','FixtureTrack','Going','Surface','RaceType','Status']))
    entries=list({str(r.get('RaceID') or (r.get('FixtureDate'),r.get('RaceTime'),r.get('RaceTitle'))):r for r in entries}.values())
    coverage['entries'].update(count=len(entries),excluded=len(entries_raw)-len(entries))
    tf=rows('sales_timeform','sales'); lots=rows('sales_auction','lots')
    sales=combine_sales(tf,lots,h)
    for k,label in [('sales_timeform','Timeform'),('sales_auction','Auction lots')]:
        coverage[k]['count']=sum(label in r['sources'] for r in sales)
    rtv_raw=rows('racing_tv','data'); rtv={}
    for r in rtv_raw:
        if norm(r.get('horseName'))!=name or not match_run(str(r.get('Date') or r.get('Date_fromURL') or '')[:10], r.get('Track')): continue
        if str(r.get('Position','')).upper() in ('NR','NON RUNNER'): continue
        if num(r.get('Age')) is not None and h.get('foalingDate') and str(r.get('Date') or '')[:4].isdigit() and str(h['foalingDate'])[:4].isdigit() and num(r.get('Age'))!=int(str(r['Date'])[:4])-int(str(h['foalingDate'])[:4]): continue
        fields=['Date','Track','RaceID','Position','Top Speed Value','Top Speed Pos','Stride Length Value','Stride Length Pos','Finishing Speed % Value','FSP Value','FSP %','0-20MPH Value','Avg Frequency Value','Avg Length Value','Total Time','OR']
        fields += [k for k in r if re.fullmatch(r'\d+f (Time|Pos|Gap)',k) and r[k] not in ('-',None,'')]
        rtv[str(r.get('RaceURL') or (r.get('Date'),r.get('RaceID')))]=pick(r,fields)
    coverage['racing_tv'].update(count=len(rtv),excluded=len(rtv_raw)-len(rtv))
    pointers={}
    for k,hist in [('live_index',False),('historic_index',True)]:
        for r in raw.get(k,{}).get(name,[]) or []:
            if not isinstance(r,dict): continue
            d,c,t=r.get('d'),r.get('k'),r.get('t')
            if not all(isinstance(v,str) for v in (d,c,t)) or not re.fullmatch(r'\d{4}-\d{2}-\d{2}',d) or not re.fullmatch(r'[a-z0-9-]+',c) or not match_run(d,c): continue
            pointers.setdefault((d,c,t),(hist,r))
        coverage[k]['count']=sum(x[0]==hist for x in pointers.values())
    chosen=sorted(pointers.items(),reverse=True)[:MAX_RUNS]
    meeting_urls={f'{RTV}/{"history/" if hist else ""}meetings/{d}_{c}.json' for (d,c,t),(hist,r) in chosen}
    with ThreadPoolExecutor(max_workers=5) as pool: meetings=dict((k,v) for k,v,e in pool.map(safe,[(u,u) for u in meeting_urls]) if v is not None)
    historical_pars={}
    if any(hist for _,(hist,_) in chosen):
        _,payload,error=safe(('historical_pars',f'{RTV}/pars-history.json'))
        historical_pars=(payload or {}).get('cells',{})
        coverage['historical_pars']={'status':'unavailable' if error else 'retrieved','count':0}
    runs=[]
    for (d,c,t),(hist,r) in chosen:
        meeting=meetings.get(f'{RTV}/{"history/" if hist else ""}meetings/{d}_{c}.json') or {}
        race=next((x for x in meeting.get('races',[]) if x.get('time')==t),None)
        if not race: continue
        field=race.get('runners',[]); runner=next((x for x in field if norm(x.get('horseKey') or x.get('horse'))==name),None)
        if not runner: continue
        m=pick(runner,['pos','splits','ranks','deltas','totalSeconds','fsp','topSpeed','z20','z30','sectionalSpeeds','finalSpeed','effGrade','finishPct','strideFt','strideFreq','slF','sfF','strideLength','rtvFreq','rtvLen','src','timePct','secPct','slPct','cadPct','ratings'])
        if hist:
            if num(runner.get('sl')) is not None: m['strideLength']={'value':runner['sl']}
            if num(runner.get('cad')) is not None: m['strideFreq']={'value':runner['cad']}
        if hist and not race.get('par'):
            for src in ('TPD','TF','McLloyd'):
                cell=historical_pars.get(f"{src}|{c}|{race.get('type') or 'FLT'}|{race.get('distF')}",{})
                fsp=cell.get('metrics',{}).get('fsp',{}).get('mean')
                if fsp is not None:
                    race={**race,'par':{'fsp':fsp,'n':cell.get('n'),'basis':src+' C&D history'}}
                    coverage['historical_pars']['count']+=1
                    break
        medians=[]
        for i in range(len(runner.get('splits') or [])):
            vals=[num(x['splits'][i]) for x in field if len(x.get('splits') or [])>i]
            vals=[v for v in vals if v is not None and v>0]
            medians.append(round(statistics.median(vals),2) if vals else None)
        runs.append(dict(date=d,course=c,time=t,history=hist,fieldSize=len(field),race=pick(race,['title','distance','distF','going','furlongs','earlyPace','raceFinishPct','par']),metrics=m,fieldMedianSplits=medians))
    coverage['sectionals_strides']={'status':'partial' if len(runs)<len(chosen) or any(k in failures for k in ('live_index','historic_index')) else 'retrieved','count':len(runs),'matched_index_runs':len(pointers),'run_limit':MAX_RUNS}
    for v in coverage.values():
        if v['status']=='retrieved' and not v['count']:v['status']='no matched records'
    data['additional']={'coverage':coverage,'sales':sales,'entries':entries,'sectionals_strides':runs,'racing_tv':list(rtv.values()),'local_results':[pick(r,['meetingDate','courseName','positionOfficial','distance','going','raceSurfaceName','raceClass','performanceRating','officialRating','racingPostRPR','timefigure','jockeyFullName','trainerFullName','prizeMoneyWon','numberOfRunners']) for r in local[:60]]}
    return data
