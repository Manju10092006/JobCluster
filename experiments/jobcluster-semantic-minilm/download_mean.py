import hashlib, json, pathlib, urllib.request, urllib.parse, time, argparse
ROOT = pathlib.Path(__file__).parent
META=json.loads((ROOT/'model_meta_mean.json').read_text(encoding='utf-8'))
REV=META['sha']
assert META['id']=='sentence-transformers/all-MiniLM-L6-v2' and REV=='46605decb5369335a3847c9f41bb0b896c07dd1a' and META['license']=='apache-2.0' and not META['private'] and not META['gated']
ap=argparse.ArgumentParser()
ap.add_argument('--weights',action='store_true')
args=ap.parse_args()
allow={'config.json','model.safetensors','tokenizer.json','tokenizer_config.json','special_tokens_map.json','vocab.txt','1_Pooling/config.json','README.md'}
for item in META['siblings']:
    name=item['rfilename']
    assert name in allow
    if (name=='model.safetensors')!=args.weights:
        continue
    p=ROOT/'model-mean'/name
    p.parent.mkdir(parents=True,exist_ok=True)
    count=0; sha=hashlib.sha256(); git=hashlib.sha1(f"blob {item['size']}\0".encode('ascii'))
    with urllib.request.urlopen('https://huggingface.co/'+META['id']+'/resolve/'+REV+'/'+name,timeout=30) as response, p.open('xb') as out:
        assert urllib.parse.urlsplit(response.geturl()).scheme=='https'
        begin=time.perf_counter()
        while True:
            chunk=response.read(1024*1024)
            if not chunk: break
            count+=len(chunk)
            if count>item['size'] or time.perf_counter()-begin>150:
                raise RuntimeError('download bounded by exact published length and 150s')
            sha.update(chunk);git.update(chunk);out.write(chunk)
    assert count==item['size'],name
    if name=='model.safetensors':
        assert sha.hexdigest()==item['lfs']['sha256']== '53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db'
    else:
        assert git.hexdigest()==item['blobId'],name
    print(name,count,sha.hexdigest(),flush=True)
if not args.weights:
    conf=json.loads((ROOT/'model-mean/config.json').read_text())
    assert conf['model_type']=='bert' and conf['hidden_size']==384 and conf['num_hidden_layers']==6 and not conf.get('auto_map')
    pool=json.loads((ROOT/'model-mean/1_Pooling/config.json').read_text())
    assert pool['pooling_mode_mean_tokens'] and not pool['pooling_mode_cls_token'] and not pool['pooling_mode_max_tokens']
    card=(ROOT/'model-mean/README.md').read_text(encoding='utf-8')
    assert 'license: apache-2.0' in card
    print('Verified architecture and declared mean pooling, model card license field',flush=True)