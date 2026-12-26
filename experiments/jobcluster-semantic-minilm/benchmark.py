"""Research only: pinned model, same-author synthetic holdout, no user data or provider calls."""
import os,sys,pathlib,json,hashlib,time,math,statistics,subprocess,socket
path=pathlib.Path(__file__).resolve().parent
assert 'jobcluster-semantic-' in path.name
for k,v in {'HF_HUB_OFFLINE':'1','TRANSFORMERS_OFFLINE':'1','HF_HUB_DISABLE_IMPLICIT_TOKEN':'1','HF_HOME':str(path/'hf-offline'),'TOKENIZERS_PARALLELISM':'false','OMP_NUM_THREADS':'2','MKL_NUM_THREADS':'2','USE_TF':'0','CUDA_VISIBLE_DEVICES':''}.items():os.environ[k]=v
os.environ['HF_HUB_DISABLE_TELEMETRY']='1'
# Refuse direct network socket connects during model load and inference.
def offline(*args,**kwargs): raise RuntimeError('network disabled for benchmark')
socket.socket.connect=offline
socket.socket.connect_ex=offline
socket.create_connection=offline
import psutil,numpy as np,torch,transformers,tokenizers,safetensors
from transformers import BertModel, BertTokenizerFast
proc=psutil.Process()
mem0=proc.memory_info()
torch.set_num_threads(2)
torch.set_num_interop_threads(1)
torch.manual_seed(0)
meta=json.loads((path/'model_meta_mean.json').read_text(encoding='utf-8'))
assert meta['id']=='sentence-transformers/all-MiniLM-L6-v2' and meta['sha']=='46605decb5369335a3847c9f41bb0b896c07dd1a' and meta['license']=='apache-2.0'
fixture_bytes=(path/'fixture.json').read_bytes()
assert hashlib.sha256(fixture_bytes).hexdigest()=='e060590cc88d617386a6c3d0261084b5d8d7568a060e8c639073bc14439e4ab2'
assert hashlib.sha1(b'blob '+str(len((path/'rankJobSearch.js').read_bytes())).encode()+b'\0'+(path/'rankJobSearch.js').read_bytes()).hexdigest()=='029bb706564f52ff33a93bf85d60fbff9a9a74c1'
fixture=json.loads(fixture_bytes)
assert len(fixture['groups'])==8 and all(len(g['jobs'])==5 for g in fixture['groups'])
root=path/'model-mean'
assert sorted(str(p.relative_to(root)).replace('\\','/') for p in root.rglob('*') if p.is_file())==sorted(x['rfilename'] for x in meta['siblings'])
sha_by_file={}
for f in meta['siblings']:
    b=(root/f['rfilename']).read_bytes()
    digest=hashlib.sha256(b).hexdigest()
    assert len(b)==f['size']
    if f['rfilename']=='model.safetensors':
        assert digest==f['lfs']['sha256']=='53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db'
    else:
        assert hashlib.sha1(f"blob {len(b)}\0".encode()+b).hexdigest()==f['blobId']
    sha_by_file[f['rfilename']]=digest
del b
pool=json.loads((root/'1_Pooling/config.json').read_text())
assert pool['pooling_mode_mean_tokens'] and not pool['pooling_mode_cls_token'] and not pool['pooling_mode_max_tokens']
weight_sha=sha_by_file['model.safetensors']
t=time.perf_counter()
tok=BertTokenizerFast.from_pretrained(root,local_files_only=True)
model, info=BertModel.from_pretrained(root,local_files_only=True,use_safetensors=True,output_loading_info=True)
assert not info['missing_keys'] and not info['mismatched_keys'] and not info['error_msgs'],str(info)
assert set(info['unexpected_keys']) <= {'embeddings.position_ids'},str(info)
model.eval().to('cpu')
info={k:sorted(v) if isinstance(v,set) else v for k,v in info.items()}
load_ms=1000*(time.perf_counter()-t)
mem1=proc.memory_info()
assert all(p.device.type=='cpu' for p in model.parameters())
print('Model loaded, CPU threads',torch.get_num_threads(),flush=True)
lex=json.loads(subprocess.run(['node',str(path/'baseline.js')],capture_output=True,text=True,check=True,timeout=15,cwd=path).stdout)
groups=fixture['groups']
texts=[]
for g in groups:
    texts.append(g['query'])
    texts.extend(j['title']+'. '+j['snippet'] for j in g['jobs'])
assert len(texts)==48
def encode(lines):
    all_vec=[]
    with torch.inference_mode():
        for offset in range(0,len(lines),16):
            batch=tok(lines[offset:offset+16],padding=True,truncation=True,max_length=256,return_tensors='pt')
            h=model(**batch).last_hidden_state
            m=batch['attention_mask'].unsqueeze(-1).to(h.dtype)
            mean=(h*m).sum(dim=1)/m.sum(dim=1).clamp(min=1e-9)
            all_vec.append(torch.nn.functional.normalize(mean,p=2,dim=1).numpy())
    vec=np.concatenate(all_vec,axis=0)
    assert vec.shape==(len(lines),384) and np.isfinite(vec).all()
    assert np.allclose(np.linalg.norm(vec,axis=1),1,atol=1e-5)
    return vec
_ = encode(texts[:6])
timings=[];embs=[]
for _ in range(3):
    t=time.perf_counter();e=encode(texts);timings.append((time.perf_counter()-t)*1000);embs.append(e)
assert np.allclose(embs[0],embs[1],atol=1e-6) and np.allclose(embs[1],embs[2],atol=1e-6)
group_ms=[]
for i,g in enumerate(groups):
    t=time.perf_counter();v=encode(texts[i*6:(i+1)*6]);group_ms.append((time.perf_counter()-t)*1000)
    assert np.allclose(v,embs[0][i*6:(i+1)*6],atol=1e-5)
mem2=proc.memory_info()
vec=embs[0]
def metrics(ids,grade):
    values=[grade[x] for x in ids]
    rr=next((1/(i+1) for i,v in enumerate(values) if v>=2),0.0)
    dcg=lambda a: sum((2**v-1)/math.log2(i+2) for i,v in enumerate(a[:5]))
    return {'rr':rr,'ndcg5':dcg(values)/dcg(sorted(values,reverse=True)),'p1':int(values[0]>=2),'grade0_top1':int(values[0]==0)}
rows=[]
for i,g in enumerate(groups):
    ids=[j['id'] for j in g['jobs']]
    grades={j['id']:j['grade'] for j in g['jobs']}
    sim=(vec[i*6+1:i*6+6] @ vec[i*6]).tolist()
    semantic=sorted(ids,key=lambda j:(-sim[ids.index(j)],ids.index(j)))
    lexical=lex[g['id']]
    assert sorted(lexical)==sorted(semantic)==sorted(ids)
    lr={j:i+1 for i,j in enumerate(lexical)};sr={j:i+1 for i,j in enumerate(semantic)}
    rrf=sorted(ids,key=lambda j:(-(1/(60+lr[j])+1/(60+sr[j])),ids.index(j)))
    orders={'provider_order':ids,'pr8_lexical':lexical,'semantic':semantic,'fixed_rrf60':rrf}
    rows.append({'group':g['id'],'query':g['query'],'score':dict(zip(ids,sim)),'orders':orders,'graded_ranks':{k:[grades[x] for x in v] for k,v in orders.items()},'metrics':{k:metrics(v,grades) for k,v in orders.items()}})
aggregate={k:{m:statistics.mean(row['metrics'][k][m] for row in rows) for m in rows[0]['metrics'][k]} for k in rows[0]['metrics']}
result={'fixture_sha256':hashlib.sha256(fixture_bytes).hexdigest(),'model_revision':meta['sha'],'model_weight_sha256':weight_sha,'metadata_file_sha256':sha_by_file,'model_load_info':info,'runtime':{'python':sys.version.split()[0],'torch':torch.__version__,'transformers':transformers.__version__,'tokenizers':tokenizers.__version__,'safetensors':safetensors.__version__,'numpy':np.__version__,'device':'cpu','threads':torch.get_num_threads(),'max_sequence_tokens':256,'batch_cap':16,'load_ms':load_ms,'48_text_batch_pass_ms':timings,'median_48_text_pass_ms':statistics.median(timings),'6_text_group_pass_ms':group_ms,'median_group_pass_ms':statistics.median(group_ms),'rss_before_model_mib':mem0.rss/2**20,'rss_after_model_mib':mem1.rss/2**20,'rss_after_inference_mib':mem2.rss/2**20,'process_peak_working_set_mib':getattr(mem2,'peak_wset',mem2.rss)/2**20},'aggregate':aggregate,'groups':rows,'limitations':'8 same-author fictional groups and 40 candidates only. No fit/tuning on frozen fixture. Query-document cosine is not a calibrated probability or eligibility check. No independent relevance or service capacity claim; no live ranking or UI changes.'}
(path/'result.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
print(json.dumps({'aggregate':aggregate,'runtime':result['runtime'],'grades':{row['group']:row['graded_ranks'] for row in rows}},indent=2),flush=True)