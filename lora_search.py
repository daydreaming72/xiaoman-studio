import copy
import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict
from . import lora_library, platform_auth

CACHE = OrderedDict()
LOCK = threading.Lock()
BASE_MODELS = {'', 'SDXL 1.0', 'Illustrious', 'Pony', 'SD 1.5', 'Flux.1 D', 'Flux.1 S', 'ZImageTurbo'}


def read_json(url):
    request = urllib.request.Request(url, headers={'Accept': 'application/json', 'User-Agent': 'XiaomanStudio/1.0'})
    try:
        with platform_auth.open_url(url,dict(request.header_items()),timeout=20) as response:
            raw = response.read(8 * 1024 * 1024 + 1)
            if len(raw) > 8 * 1024 * 1024:
                raise ValueError('搜索结果过大，请缩小关键词范围。')
            return json.loads(raw), response.headers.get('Link', '')
    except urllib.error.HTTPError as error:
        raise ValueError(platform_auth.http_message(error.code)) from None
    except (urllib.error.URLError, TimeoutError, OSError) as error:
        raise ValueError('连接模型平台失败，请检查网络或切换搜索来源。') from error
    except json.JSONDecodeError as error:
        raise ValueError('模型平台未返回有效结果，请稍后重试。') from error


def strings(value):
    if isinstance(value, str):
        return [value] if value else []
    return [word for word in value if isinstance(word, str) and word] if isinstance(value, list) else []


def civitai_images(images):
    result=[]
    for image in images:
        url=image.get('url','')
        parsed=urllib.parse.urlsplit(url)
        if image.get('type','image')!='image' or parsed.scheme!='https' or parsed.hostname!='image.civitai.com':
            continue
        thumbnail=re.sub(r'/original=true/', '/width=360/', url)
        result.append({'url':thumbnail,'original':url})
        if len(result)==2:break
    return result


def huggingface_images(model,url):
    files=[file.get('rfilename','') for file in model.get('siblings',[]) if str(file.get('rfilename','')).lower().endswith(('.png','.jpg','.jpeg','.webp')) and '..' not in str(file.get('rfilename','')).split('/')]
    files.sort(key=lambda name:(not any(word in name.lower() for word in ['sample','example','preview','demo','result','output']),name))
    revision=model.get('sha','main')
    if not re.fullmatch(r'[a-f0-9]{40}',revision):revision='main'
    result=[]
    for name in files[:2]:
        image=url+'/resolve/'+revision+'/'+urllib.parse.quote(name,safe='/')
        result.append({'url':image,'original':image})
    return result


def civitai(query, base, sort, cursor):
    params = {'query': query, 'types': 'LORA', 'limit': 12, 'sort': {'downloads': 'Most Downloaded', 'newest': 'Newest', 'rating': 'Highest Rated'}[sort]}
    if base:
        params['baseModels'] = base
    if cursor:
        params['cursor'] = cursor
    data, _ = read_json('https://civitai.com/api/v1/models?' + urllib.parse.urlencode(params))
    items = []
    for model in data.get('items', []):
        model_id = model.get('id')
        if not isinstance(model_id, int) or model.get('type') not in {'LORA', 'LoCon'}:
            continue
        url = 'https://civitai.com/models/' + str(model_id)
        versions = []
        for version in model.get('modelVersions', []):
            version_id = version.get('id')
            if not isinstance(version_id, int):
                continue
            files=[]
            for file in version.get('files',[]):
                name=str(file.get('name',''))
                if file.get('type')!='Model':continue
                key=lora_library.register({'source':'civitai','version_id':version_id,'file_id':file.get('id'),'file':name,'triggers':strings(version.get('trainedWords')),'base':str(version.get('baseModel') or ''),'reference':next((im['url'] for im in civitai_images(version.get('images',[]))),None)}) if name.lower().endswith('.safetensors') else ''
                files.append({'name':name,'size_mb':round(float(file.get('sizeKB') or 0)/1024,1),'download_key':key})
            versions.append({'name': str(version.get('name', '')), 'base': str(version.get('baseModel') or '未标注'), 'triggers': strings(version.get('trainedWords')), 'files': files, 'url': url + '?modelVersionId=' + str(version_id), 'images':civitai_images(version.get('images',[]))})
        items.append({'name': str(model.get('name', '')), 'author': str((model.get('creator') or {}).get('username', '未标注')), 'tags': strings(model.get('tags')), 'downloads': model.get('stats', {}).get('downloadCount', 0), 'url': url, 'versions': versions})
    metadata = data.get('metadata') or {}
    cursor = metadata.get('nextCursor')
    if cursor is None and metadata.get('nextPage'):
        cursor = urllib.parse.parse_qs(urllib.parse.urlsplit(metadata['nextPage']).query).get('cursor', [''])[0]
    return {'items': items, 'next_cursor': str(cursor) if cursor is not None else ''}


def huggingface(query, sort, cursor):
    params = {'search': query, 'filter': 'lora', 'limit': 12, 'full': 'true', 'cardData': 'true', 'sort': {'downloads': 'downloads', 'newest': 'createdAt', 'rating': 'likes'}[sort], 'direction': -1}
    if cursor:
        params['cursor'] = cursor
    data, link = read_json('https://huggingface.co/api/models?' + urllib.parse.urlencode(params))
    items = []
    for model in data:
        model_id = model.get('id', '')
        if not re.fullmatch(r'[\w.-]+(?:/[\w.-]+)?', model_id):
            continue
        card = model.get('cardData') or {}
        tags = strings(model.get('tags'))
        bases = strings(card.get('base_model'))
        if not bases:
            bases = [tag.removeprefix('base_model:adapter:') for tag in tags if tag.startswith('base_model:adapter:')]
        url = 'https://huggingface.co/' + urllib.parse.quote(model_id, safe='/')
        triggers = strings(card.get('trigger_words') or card.get('trainedWords') or card.get('instance_prompt'))
        files=[]
        revision=model.get('sha','main')
        images=huggingface_images(model,url)
        for file in model.get('siblings',[]):
            name=str(file.get('rfilename',''))
            if not name.endswith('.safetensors'):continue
            key=lora_library.register({'source':'huggingface','repo':model_id,'revision':revision,'file':name,'triggers':triggers,'base':', '.join(bases),'reference':images[0]['url'] if images else None})
            files.append({'name':name,'size_mb':None,'download_key':key})
        items.append({'name': model_id, 'author': str(model.get('author') or model_id.split('/')[0]), 'tags': tags, 'downloads': model.get('downloads', 0), 'url': url, 'versions': [{'name': 'main', 'base': ', '.join(bases) or '作者未标注，请核对模型说明', 'triggers': triggers, 'files': files, 'url': url + '/tree/main','images':huggingface_images(model,url)}]})
    next_cursor = ''
    for match in re.finditer(r'<([^>]+)>;\s*rel="next"', link):
        parsed = urllib.parse.urlsplit(match.group(1))
        if parsed.hostname == 'huggingface.co' and parsed.path == '/api/models':
            next_cursor = urllib.parse.parse_qs(parsed.query).get('cursor', [''])[0]
    return {'items': items, 'next_cursor': next_cursor}


def search(query, source='civitai', base='', sort='downloads', cursor=''):
    query = query.strip()
    if not query:
        raise ValueError('请输入角色名、画风或其他 LoRA 关键词。')
    if source not in {'civitai', 'huggingface'} or base not in BASE_MODELS or sort not in {'downloads', 'newest', 'rating'}:
        raise ValueError('搜索选项无效，请重新选择。')
    if len(query) > 300 or len(cursor) > 2000:
        raise ValueError('搜索条件过长，请缩短关键词后重试。')
    key = (query, source, base if source == 'civitai' else '', sort, cursor)
    with LOCK:
        cached = CACHE.get(key)
        if cached and time.monotonic() - cached[0] < 300:
            CACHE.move_to_end(key)
            return dict(copy.deepcopy(cached[1]), cached=True)
    result = civitai(query, base, sort, cursor) if source == 'civitai' else huggingface(query, sort, cursor)
    result.update(source=source, cached=False)
    with LOCK:
        CACHE[key] = (time.monotonic(), copy.deepcopy(result))
        while len(CACHE) > 64:
            CACHE.popitem(last=False)
    return result
