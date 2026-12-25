import json
import os
from pathlib import Path
import re
import shutil
import threading
import uuid
from datetime import datetime,timezone
import folder_paths

ROOT=Path(folder_paths.get_user_directory())/'default/xiaoman_studio/prompt-presets'
TRASH=ROOT/'trash'
LOCK=threading.RLock()

def now():return datetime.now(timezone.utc).isoformat()
def path_for(identity):
    if not isinstance(identity,str) or not re.fullmatch('[a-f0-9]{32}',identity):raise ValueError('提示词方案编号无效。')
    return ROOT/(identity+'.json')
def read(path):return json.loads(path.read_text(encoding='utf8'))
def listing():
    with LOCK:
        ROOT.mkdir(parents=True,exist_ok=True)
        items=[read(p) for p in ROOT.glob('*.json')]
        trash=[{key:value for key,value in read(p).items() if key in {'id','name','updated_at'}} for p in TRASH.glob('*.json')] if TRASH.exists() else []
        return {'items':sorted(items,key=lambda item:item['updated_at'],reverse=True),'trash':sorted(trash,key=lambda item:item['updated_at'],reverse=True)}
def validate(payload):
    if not isinstance(payload,dict) or not isinstance(payload.get('fields'),list) or not payload['fields']:raise ValueError('方案需要包含绘图提示词。')
    if len(json.dumps(payload,ensure_ascii=False).encode())>4*1024*1024:raise ValueError('此方案超过 4 MB，请拆分保存。')
    for field in payload['fields']:
        if not isinstance(field,dict) or not isinstance(field.get('text'),str) or type(field.get('negative')) is not bool:raise ValueError('提示词字段格式无效。')
    if not any(field['text'].strip() for field in payload['fields']):raise ValueError('请先填写提示词，再保存方案。')
    if not isinstance(payload.get('meta',{}),dict):raise ValueError('角色设定格式无效。')
    return payload

def save(data):
    identity=data.get('id') or uuid.uuid4().hex
    path=path_for(identity);name=str(data.get('name','')).strip();note=str(data.get('note',''))
    if not name or len(name)>120:raise ValueError('请输入 1–120 字的方案名称。')
    payload=validate(data.get('payload'))
    with LOCK:
        ROOT.mkdir(parents=True,exist_ok=True)
        if data.get('id') and not path.exists():raise ValueError('该方案已被删除，请新建方案或从回收区恢复。')
        if any(p!=path and read(p)['name'].casefold()==name.casefold() for p in ROOT.glob('*.json')):raise ValueError('已有同名方案，请改名，或编辑已有方案。')
        old=read(path) if path.exists() else None
        item={'id':identity,'name':name,'note':note,'payload':payload,'created_at':old['created_at'] if old else now(),'updated_at':now()}
        temporary=path.with_suffix('.tmp');temporary.write_text(json.dumps(item,ensure_ascii=False,indent=2),encoding='utf8')
        if old:
            backup=ROOT/'revisions'/identity;backup.mkdir(parents=True,exist_ok=True);shutil.copy2(path,backup/(uuid.uuid4().hex+'.json'))
        os.replace(temporary,path)
        return item

def delete(identity):
    path=path_for(identity)
    with LOCK:
        if not path.is_file():raise ValueError('该方案不存在或已删除。')
        TRASH.mkdir(parents=True,exist_ok=True);os.replace(path,TRASH/path.name)
        return {'id':identity}
def restore(identity):
    target=path_for(identity);source=TRASH/target.name
    with LOCK:
        if not source.is_file():raise ValueError('回收记录不存在。')
        item=read(source)
        if target.exists() or any(read(p)['name'].casefold()==item['name'].casefold() for p in ROOT.glob('*.json')):raise ValueError('已有同名方案，未覆盖。请先给现有方案改名。')
        os.replace(source,target)
        return item
