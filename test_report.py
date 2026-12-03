"""Offline fixture regression. Run: python test_report.py path/to/AMBIENCE.json"""
import json,sys
from pathlib import Path
from datetime import datetime,timezone
# Allow offline normalization/PDF test where web dependencies are not installed.
try: import requests
except ModuleNotFoundError:
    import types
    sys.modules['requests']=types.ModuleType('requests')
try: import flask
except ModuleNotFoundError:
    import types
    flask=types.ModuleType('flask')
    for k in ('Blueprint','request','jsonify','send_file'):setattr(flask,k,None)
    sys.modules['flask']=flask
from report_sources import collect,RTV
from horse_catalog import prepare,render_pdf,SECTIONS
p=json.loads(Path(sys.argv[1]).read_text())
responses={v['url']:v['data'] for v in p['sources'].values()}
for m in p['sectionalsAndStrides']: responses[m['url']]=m['data']
for hist in (False,True):
    responses[f'{RTV}/{"history/" if hist else ""}horses.json']={'AMBIENCE':[r for r in p['sectionalRunIndex'] if r['hist']==hist]}
h={'horseCode':p['horseCode'],'horseName':p['horseName'],'damName':p['damName'],'sireName':'FRANKEL','foalingDate':'2024-02-16','horseGender':'f','horseAge':2}
# Fixture surrogate; not a real Global Sports API response.
h['performances']=[{**r,'race':r} for r in p['sources']['racePerformance']['data']['data'] if str(r['horseCode']).lstrip('0')==p['horseCode'].lstrip('0')]
d=collect(prepare(h), responses.__getitem__); a=d['additional']
print(json.dumps(a['coverage'],indent=2))
assert len(a['local_results'])==3
assert len(a['sales'])==1 and a['sales'][0]['price']==850000 and len(a['sales'][0]['sources'])==2
assert len(a['sectionals_strides'])==3
assert len(a['racing_tv'])==3
# Test missing sources do not prevent generation.
empty=collect(prepare(h),lambda url: (_ for _ in ()).throw(IOError()))
assert not empty['additional']['sales'] and not empty['additional']['sectionals_strides']
narrative={k:'Offline test placeholder; no AI provider called.' for k in SECTIONS}
pdf=render_pdf(d,narrative)
assert pdf.read(5)==b'%PDF-'
pdf.seek(0); Path('/tmp/ai-report-test.pdf').write_bytes(pdf.read())
print('PASS: verified identity, deduplicated sales and Racing TV, matched sectional meetings, graceful missing data, PDF rendering')
