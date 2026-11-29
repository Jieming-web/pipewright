# 从 SWE-bench/experiments 的逐题结果为难题探针挑题（docs/plans/2026-11-29-T2-baseline-and-hard-probe.md）。用法：python scripts/select_hard_candidates.py <experiments 克隆>/evaluation/verified <输出.json>
import json, glob, os, sys, collections
from datasets import load_dataset
R = sys.argv[1]
d = load_dataset('SWE-bench/SWE-bench_Verified', split='test', revision='78f471bf655a3137b2e8a75af1501690ec009ec3')
diff = {r['instance_id']: r['difficulty'] for r in d}
hard = [i for i, v in diff.items() if v in ('1-4 hours', '>4 hours')]
subs = {}
calls = collections.defaultdict(list)
for f in glob.glob(f'{R}/*/results/results.json'):
    subs[f.split('/')[-3]] = set(json.load(open(f))['resolved'])
for f in glob.glob(f'{R}/*/per_instance_details.json'):
    name = f.split('/')[-2]; d = json.load(open(f))
    subs[name] = {k for k, v in d.items() if v.get('resolved')}
    for k, v in d.items():
        if v.get('api_calls'): calls[k].append(v['api_calls'])
PEERS = ['20250805_openhands-Qwen3-Coder-30B-A3B-Instruct', '20250901_entroPO_R2E_QwenCoder30BA3B', '20251209_mini-v1.17.2_devstral-small-2512',
         '20250725_sweagent_devstral_small_2507', '20251110_frogboss-32b', '20250616_Skywork-SWE-32B']
modern = [s for s in subs if s[:6] >= '202508']
for p in PEERS: print(p, f'{len(subs[p])/5:.1f}%', 'hard:', sum(i in subs[p] for i in hard), '/45')
rows = []
for i in hard:
    rows.append(dict(id=i, diff=diff[i], all=sum(i in s for s in subs.values()) / len(subs),
                     modern=sum(i in subs[s] for s in modern) / len(modern), peers=sum(i in subs[p] for p in PEERS), calls=sorted(calls[i])[len(calls[i])//2] if calls[i] else None))
pick = sorted((r for r in rows if 0.09 <= r['modern'] <= 0.75 and r['id'] != 'astropy__astropy-13579'), key=lambda r: -r['modern'])
import subprocess
commit = subprocess.run(['git', '-C', R, 'rev-parse', 'HEAD'], capture_output=True, text=True, check=True).stdout.strip()
doc = {"source": {"repo": "https://github.com/SWE-bench/experiments", "commit": commit,
                  "dataset": "SWE-bench/SWE-bench_Verified@78f471bf655a3137b2e8a75af1501690ec009ec3"},
       "rule": "difficulty in {1-4 hours, >4 hours}; exclude astropy__astropy-13579 (already run); keep 0.09 <= modern <= 0.75 where modern = share of submissions dated >= 2025-08 that resolved it",
       "peers": "6 open ~30B submissions (see scripts/select_hard_candidates.py PEERS); peers = how many of them resolved it",
       "candidates": pick}
open(sys.argv[2], 'w').write(json.dumps(doc, indent=1) + "\n")  # 2026-11-29 的结果即 eval/tasksets/hard-v1-candidates.json
print(len(subs), 'subs;', len(modern), 'modern(>=2025-08)')
for r in sorted(rows, key=lambda r: -r['modern']):
    print(f"{r['id']:<34} {r['diff']:<10} all={r['all']:.2f} modern={r['modern']:.2f} peers={r['peers']}/6 med_calls={r['calls']}")
