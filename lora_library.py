import hashlib
import json
import os
import re
import shutil
import struct
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

import folder_paths
from safetensors import safe_open
from PIL import Image
from . import platform_auth

ROOT = Path(folder_paths.get_folder_paths('loras')[0]).resolve()
STATE = Path(folder_paths.get_user_directory()) / 'default/xiaoman_studio/lora-library'
STATE.mkdir(parents=True, exist_ok=True)
TRASH = STATE / 'trash'
JOBS = {}
CATALOG = {}
LOCK = threading.RLock()

def register(descriptor):
    key=hashlib.sha256(json.dumps(descriptor,sort_keys=True).encode()).hexdigest()
    with LOCK:
        CATALOG[key]=descriptor
        if len(CATALOG)>10000:CATALOG.pop(next(iter(CATALOG)))
    return key

def local_path(name):
    if not isinstance(name,str) or not name or '\\' in name or any(part in {'','..','.'} for part in name.split('/')):raise ValueError('模型名称无效。')
    path=(ROOT/name).resolve()
    if not path.is_relative_to(ROOT) or path.suffix.lower()!='.safetensors':raise ValueError('仅支持 LoRA 目录中的 safetensors 文件。')
    return path

def record_path(name):return STATE/(hashlib.sha256(name.encode()).hexdigest()+'.json')
def metadata(name):
    p=record_path(name)
    return json.loads(p.read_text(encoding='utf8')) if p.is_file() else {}
def write_metadata(name,data):
    p=record_path(name);tmp=p.with_suffix('.tmp');tmp.write_text(json.dumps(data,ensure_ascii=False),encoding='utf8');os.replace(tmp,p)
def reference_path(name):
    path=local_path(name)
    meta=metadata(name)
    if meta.get('reference'):
        ref=(STATE/meta['reference']).resolve()
        if ref.is_relative_to(STATE) and ref.is_file():return ref
    for suffix in ['.preview.png','.preview.jpg','.png','.jpg','.webp']:
        ref=path.with_suffix(suffix)
        if ref.is_file():return ref
    return None

def comfy_names():
    return {name.replace('\\','/'):name for name in folder_paths.get_filename_list('loras')}

def normalize_prompt_loras(data):
    prompt=data.get('prompt',{}) if isinstance(data,dict) else {}
    if not isinstance(prompt,dict):return data
    names=comfy_names()
    for node in prompt.values():
        if not isinstance(node,dict) or node.get('class_type') not in {'LoraLoader','LoraLoaderModelOnly'}:continue
        inputs=node.get('inputs',{});name=inputs.get('lora_name') if isinstance(inputs,dict) else None
        if isinstance(name,str):inputs['lora_name']=names.get(name.replace('\\','/'),name)
    return data

def listing():
    files=[]
    names=comfy_names()
    for path in sorted(ROOT.rglob('*.safetensors')):
        if path.is_symlink() or not path.resolve().is_relative_to(ROOT):continue
        name=path.relative_to(ROOT).as_posix();data=metadata(name)
        files.append({'name':name,'comfy_name':names.get(name,name),'bytes':path.stat().st_size,'triggers':data.get('triggers',[]),'base':data.get('base','作者未标注'),'reference':reference_path(name) is not None})
    trash=[]
    if TRASH.exists():
        for path in TRASH.glob('*/record.json'):
            data=json.loads(path.read_text(encoding='utf8'));trash.append({'id':path.parent.name,'name':data['name']})
    with LOCK: jobs=[dict(job) for job in JOBS.values()]
    return {'files':files,'trash':trash,'jobs':jobs,'comfy_names':list(names.values())}

def start(key):
    with LOCK:
        if key not in CATALOG:raise ValueError('搜索结果已过期，请重新搜索。')
        for job in JOBS.values():
            if job['key']==key and job['state'] in {'queued','downloading','checking','ready'} and (job['state']!='ready' or local_path(job['name']).is_file()):return dict(job)
        if sum(job['state'] in {'queued','downloading','checking'} for job in JOBS.values())>=2:raise ValueError('已有两个下载任务，请完成或取消后再添加。')
        descriptor=dict(CATALOG[key]);job={'id':uuid.uuid4().hex,'key':key,'state':'queued','received':0,'total':0,'name':'','triggers':descriptor.get('triggers',[]),'base':descriptor.get('base',''),'error':''}
        JOBS[job['id']]=job
        threading.Thread(target=download,args=(job,descriptor),daemon=True).start()
        return dict(job)

def status(identity):
    with LOCK:
        if identity not in JOBS:raise ValueError('下载任务不存在，请重新搜索下载。')
        return dict(JOBS[identity])
def cancel(identity):
    with LOCK:
        job=JOBS[identity]
        if job['state'] in {'queued','downloading'}:job['cancel']=True
        return dict(job)
def update(job,**values):
    with LOCK:job.update(values)

def resolve_download(desc):
    from .lora_search import read_json
    if desc['source']=='civitai':
        data,_=read_json('https://civitai.com/api/v1/model-versions/'+str(desc['version_id']))
        file=next((f for f in data.get('files',[]) if f.get('id')==desc['file_id'] and str(f.get('name','')).lower().endswith('.safetensors')),None)
        if not file:raise ValueError('该版本的模型文件已变更，请重新搜索。')
        return file['downloadUrl'],file.get('hashes',{}).get('SHA256','').lower(),int(float(file.get('sizeKB') or 0)*1024)
    from huggingface_hub import get_hf_file_metadata,hf_hub_url
    url=hf_hub_url(desc['repo'],desc['file'],revision=desc['revision'])
    info=get_hf_file_metadata(url,token=platform_auth.token('huggingface') or False)
    sha=info.etag if re.fullmatch(r'[a-f0-9]{64}',info.etag or '') else ''
    return url,sha,info.size or 0

class Redirect(platform_auth.AuthRedirect):
    def redirect_request(self,req,fp,code,msg,headers,newurl):
        validate_url(newurl)
        return super().redirect_request(req,fp,code,msg,headers,newurl)
def validate_url(url):
    parsed=urllib.parse.urlsplit(url);host=parsed.hostname or ''
    domains=('civitai.com','civitai.green','civitaiarchive.com','huggingface.co','hf.co','xethub.hf.co','cloudflarestorage.com')
    if parsed.scheme!='https' or parsed.username or not any(host==domain or host.endswith('.'+domain) for domain in domains):raise ValueError('模型下载地址不是支持的平台地址。')
def open_remote(url):
    validate_url(url)
    return urllib.request.build_opener(Redirect(platform_auth.platform_for(url))).open(urllib.request.Request(url,headers={'User-Agent':'XiaomanStudio/1.0',**platform_auth.headers(url)}),timeout=40)

def download(job,desc):
    part=ROOT/'.studio-downloads'/(job['id']+'.part')
    try:
        ROOT.mkdir(parents=True,exist_ok=True)
        part.parent.mkdir(parents=True,exist_ok=True)
        url,sha,size=resolve_download(desc)
        if job.get('cancel'):raise InterruptedError()
        if size and shutil.disk_usage(ROOT).free<size+256*1024**2:raise ValueError('LoRA 所在磁盘空间不足。')
        name=re.sub(r'[^\w.\-]+','_',Path(desc['file']).name)[:150]
        if not name.lower().endswith('.safetensors'):raise ValueError('只自动下载 safetensors 格式的模型。')
        name='Online/'+job['key'][:12]+'_'+name
        path=local_path(name);path.parent.mkdir(parents=True,exist_ok=True)
        if path.exists():
            update(job,state='ready',name=name,received=path.stat().st_size,total=path.stat().st_size);return
        digest=hashlib.sha256();received=0
        with open_remote(url) as response,part.open('wb') as out:
            total=int(response.headers.get('Content-Length') or size or 0)
            update(job,state='downloading',total=total)
            while True:
                if job.get('cancel'):raise InterruptedError()
                chunk=response.read(1024*1024)
                if not chunk:break
                if shutil.disk_usage(ROOT).free<len(chunk)+32*1024**2:raise ValueError('下载磁盘空间不足。')
                out.write(chunk);digest.update(chunk);received+=len(chunk);update(job,received=received)
            if total and received!=total:raise ValueError('下载未完整，请重试。')
        update(job,state='checking')
        if sha and digest.hexdigest()!=sha:raise ValueError('模型校验值不符，请重试。')
        with safe_open(str(part),framework='pt',device='cpu') as handle:
            keys=list(handle.keys())
            if not keys or not any(any(word in key.lower() for word in ['lora','lokr','hada','dora']) for key in keys):raise ValueError('文件没有可识别的 LoRA 权重，请查看模型说明。')
        os.replace(part,path)
        meta={'triggers':desc.get('triggers',[]),'base':desc.get('base',''),'source':desc.get('source'),'sha256':digest.hexdigest()}
        reference=desc.get('reference')
        if reference:
            try:
                with open_remote(reference) as response:raw=response.read(16*1024*1024+1)
                if len(raw)<=16*1024*1024:
                    ref=STATE/(job['key']+'.jpg');save_reference_bytes(raw,ref);meta['reference']=ref.name
            except Exception:pass
        write_metadata(name,meta)
        folder_paths.filename_list_cache.pop('loras',None)
        update(job,state='ready',name=name)
    except InterruptedError:update(job,state='cancelled',error='下载已取消。')
    except urllib.error.HTTPError as error:update(job,state='error',error=platform_auth.http_message(error.code))
    except Exception as error:
        status_code=getattr(getattr(error,'response',None),'status_code',None)
        update(job,state='error',error=platform_auth.http_message(status_code) if status_code else platform_auth.redact(str(error)))
    finally:
        if part.exists():part.unlink()

def save_reference_bytes(raw,destination):
    import io
    with Image.open(io.BytesIO(raw)) as picture:
        picture.thumbnail((1024,1024));picture.convert('RGB').save(destination,format='JPEG',quality=90)
def save_reference(name,raw):
    if not local_path(name).is_file():raise ValueError('模型不存在。')
    meta=metadata(name);ref=STATE/(hashlib.sha256(name.encode()).hexdigest()+'.jpg');save_reference_bytes(raw,ref);meta['reference']=ref.name;write_metadata(name,meta)

def trash_file(name):
    with LOCK:
        path=local_path(name)
        if not path.is_file():raise ValueError('模型不存在或已删除。')
        identity=uuid.uuid4().hex;target=TRASH/identity;target.mkdir(parents=True)
        record={'name':name};(target/'record.json').write_text(json.dumps(record,ensure_ascii=False),encoding='utf8')
        shutil.move(str(path),str(target/'model.safetensors'))
        folder_paths.filename_list_cache.pop('loras',None)
        return {'id':identity,'name':name}
def restore_file(identity):
    if not re.fullmatch('[a-f0-9]{32}',identity):raise ValueError('回收记录无效。')
    with LOCK:
        target=TRASH/identity;record=json.loads((target/'record.json').read_text(encoding='utf8'));path=local_path(record['name'])
        if path.exists():raise ValueError('存在同名模型，未覆盖。')
        path.parent.mkdir(parents=True,exist_ok=True);shutil.move(str(target/'model.safetensors'),str(path));(target/'record.json').unlink();target.rmdir()
        folder_paths.filename_list_cache.pop('loras',None)
        return record
