import re
import hashlib
import json
import sqlite3
import time
import threading
from functools import lru_cache
from pathlib import Path

import folder_paths
import torch
from .storage import STATE
from .semantic_support import tag_labels

LOCK = threading.Lock()
translator = None
loaded_direction = None
MODEL_LOADS = 0
CACHE = STATE / 'translation-cache.sqlite3'
with sqlite3.connect(CACHE) as database:
    database.execute('CREATE TABLE IF NOT EXISTS translations (key TEXT PRIMARY KEY, value TEXT NOT NULL, created REAL NOT NULL)')

GLOSSARY = {
    '1girl': '一名女性角色', '1boy': '一名男性角色', 'solo': '单人',
    'medium hair': '中长发', 'short hair': '短发', 'long hair': '长发',
    'purple hair': '紫色头发', 'silver hair': '银色头发', 'white hair': '白发',
    'purple eyes': '紫色眼睛', 'blue eyes': '蓝色眼睛', 'red eyes': '红色眼睛',
    'side bangs': '侧刘海', 'curled hair ends': '发尾卷曲', 'black choker': '黑色颈环',
    'white short dress': '白色短连衣裙', 'white dress': '白色连衣裙',
    'long sleeves': '长袖', 'wide sleeves': '宽袖', 'black shawl': '黑色披肩',
    'strappy heels': '细带高跟鞋', 'large breasts': '丰满胸部', 'mature female': '成熟女性',
    'standing': '站姿', 'sitting': '坐姿', 'crossed legs': '交叉双腿',
    'looking at viewer': '看向镜头', 'full body': '全身', 'upper body': '上半身',
    'flat color': '平涂', 'flat shading': '平涂明暗', 'cel shading': '赛璐璐上色',
    'clean lineart': '干净的线稿', 'delicate lineart': '细腻线稿',
    'character illustration': '角色立绘', 'anime illustration': '动漫插画',
    'anime style': '动漫画风', 'simple shading': '简单明暗', 'soft shading': '柔和明暗',
    'painterly': '厚涂绘画感', 'watercolor painting': '水彩画',
    'soft color washes': '柔和水彩晕染', 'paper texture': '纸张纹理',
    'monochrome': '单色／黑白', 'crosshatching': '交叉排线', 'ink illustration': '水墨／墨线插画',
    'masterpiece': '杰作', 'best quality': '最佳画质', 'amazing quality': '高画质',
    'very aesthetic': '高美感', 'absurdres': '超高分辨率', 'high detail': '高细节',
    'soft lighting': '柔和光照', 'volumetric lighting': '体积光',
    'shallow depth of field': '浅景深', 'depth of field': '景深效果',
    'realistic texture': '写实质感', 'smooth gradients': '平滑渐变',
    'worst quality': '最差画质', 'low quality': '低画质', 'lowres': '低分辨率',
    'bad anatomy': '人体结构错误', 'bad hands': '手部畸形', 'extra fingers': '多余手指',
    'missing fingers': '缺少手指', 'extra arms': '多余手臂', 'extra limbs': '多余肢体',
    'watermark': '水印', 'signature': '签名', 'text': '文字', 'blurry': '模糊',
    'jpeg artifacts': 'JPEG 压缩伪影', 'deformed': '形体扭曲',
    'light purple hair': '浅紫色头发', 'pinkish purple hair': '偏粉紫色头发',
    'orchid hair': '兰紫色头发', 'light pink hair': '浅粉色头发',
    'black hair': '黑发', 'brown hair': '棕发', 'blonde hair': '金发',
    'green eyes': '绿色眼睛', 'golden eyes': '金色眼睛',
    'extra hands': '多余的手', 'three hands': '三只手', 'multiple arms': '多条手臂',
    'third hand': '第三只手', 'extra limb': '多余肢体', 'fused limbs': '融合的肢体',
    'bent knee': '弯曲的膝盖', 'bent legs': '弯曲的腿', 'knee up': '抬起膝盖',
    'folded leg': '折叠的腿', 'missing limbs': '缺失肢体', 'malformed limbs': '畸形肢体',
    'bad feet': '脚部畸形', 'deformed feet': '变形的脚', 'extra legs': '多余的腿',
    'fused legs': '融合的腿', 'spread legs': '双腿分开',
    'jacket': '夹克', 'leather jacket': '皮夹克', 'coat': '外套', 'cardigan': '开衫',
    'thighhighs': '过膝袜', 'pantyhose': '连裤袜', 'stockings': '长筒袜',
    'socks': '袜子', 'boots': '靴子', 'shoes': '鞋子', 'upskirt': '裙底视角',
    'panties': '内裤', 'nsfw': '成人内容', 'nude': '裸体', 'nipples': '乳头',
    'hair over face': '头发遮脸', 'hair covering eyes': '头发遮住眼睛',
    'thick outlines': '粗轮廓线', 'bold lineart': '粗重线稿', 'sketch': '素描草稿',
    'rough lineart': '粗糙线稿', 'old': '年老', 'cartoonish': '卡通化',
    'multiple views': '多个视角', 'close-up': '特写', 'cropped legs': '腿部被裁切',
    'cropped feet': '脚被裁切', 'cropped hands': '手被裁切', 'out of frame': '画面之外',
    'deep pink hair': '深粉色头发', 'magenta hair': '品红色头发',
    'fused fingers': '融合的手指', 'malformed hands': '畸形的手',
    'mutated hands': '变异的手', 'poorly drawn hands': '绘制不佳的手',
    'extra digit': '多余手指', 'fewer digits': '手指数量不足', 'bad proportions': '比例失调',
}
ZH_GLOSSARY = {value: key for key, value in GLOSSARY.items()}



def cache_key(direction, text, protected=()):
    version='v7-en-zh' if direction.startswith('en-zh') else 'v4-tags'
    return hashlib.sha256(json.dumps([version, direction, text, sorted(set(protected))], ensure_ascii=False).encode()).hexdigest()

def legacy_cache_key(direction,text,protected=()):
    return hashlib.sha256(json.dumps(['v4-tags',direction,text,sorted(set(protected))],ensure_ascii=False).encode()).hexdigest()


@lru_cache(maxsize=2048)
def cache_get(key):
    with sqlite3.connect(CACHE, timeout=10) as database:
        row = database.execute('SELECT value FROM translations WHERE key=?', (key,)).fetchone()
    return row[0] if row else None


def cache_write(items):
    if not items:
        return
    with sqlite3.connect(CACHE, timeout=10) as database:
        database.executemany('INSERT OR REPLACE INTO translations VALUES (?, ?, ?)', [(key, value, time.time()) for key, value in items])
        database.execute('DELETE FROM translations WHERE key NOT IN (SELECT key FROM translations ORDER BY created DESC LIMIT 10000)')
    cache_get.cache_clear()


def cache_stats():
    with sqlite3.connect(CACHE, timeout=10) as database:
        count = database.execute('SELECT COUNT(*) FROM translations').fetchone()[0]
    return {'entries': count, 'model_loads': MODEL_LOADS}


def get_model(direction):
    global translator, loaded_direction, MODEL_LOADS
    if loaded_direction != direction:
        from transformers import MarianMTModel, MarianTokenizer
        path = Path(folder_paths.models_dir) / 'translation' / ('opus-mt-' + direction)
        translator = None
        tokenizer = MarianTokenizer.from_pretrained(str(path), local_files_only=True)
        model = MarianMTModel.from_pretrained(str(path), local_files_only=True).eval()
        translator = tokenizer, model
        loaded_direction = direction
        MODEL_LOADS += 1
    return translator


# Readable Chinese labels for common drawing terms; no prompt filtering.
GLOSSARY.update({
 'adult woman':'成年女性','adult man':'成年男性','adult male':'成年男性','adult female':'成年女性','woman':'女性','man':'男性','female':'女性','male':'男性','1 girl':'一名女性角色','1 boy':'一名男性角色',
 'normal breasts':'正常大小的胸部','small breasts':'较小的胸部','medium breasts':'中等大小的胸部','slender':'纤细体型','slim waist':'纤细腰部','long legs':'修长双腿','bare shoulders':'露肩','collarbone':'锁骨',
 'highres':'高分辨率','high resolution':'高分辨率','ultra detailed':'超精细','highly detailed':'高度细致','detailed':'细致','detailed background':'细致背景','sharp focus':'清晰对焦','vivid colors':'鲜艳色彩','muted colors':'低饱和色彩','natural colors':'自然色彩',
 'backlighting':'背光','backlight':'背光','backlit':'背光照明','rim lighting':'轮廓光','soft rim lighting':'柔和轮廓光','natural lighting':'自然光照','natural light':'自然光','soft daylight':'柔和日光','warm lighting':'温暖光照','cinematic lighting':'电影感光照','ambient lighting':'环境光照','ambient occlusion':'环境光遮蔽','sunlight':'阳光','moonlight':'月光',
 'portrait':'肖像','closeup':'特写','close up':'特写','wide shot':'远景','medium shot':'中景','side view':'侧视图','from above':'俯视','from below':'仰视','eye level':'平视','dutch angle':'倾斜镜头','three quarter view':'四分之三侧视角','centered composition':'居中构图','rule of thirds':'三分法构图',
 'red sweater':'红色毛衣','blue shirt':'蓝色衬衫','black skirt':'黑色裙子','black long skirt':'黑色长裙','white sneakers':'白色运动鞋','silver hairclip':'银色发夹','blue nails':'蓝色指甲','green eyes':'绿色眼睛','red shoulder tattoo':'肩部红色纹身',
 'reading a book':'阅读书籍','sitting on a park bench':'坐在公园长椅上','sitting by window':'坐在窗边','sitting by a window':'坐在窗边','looking away':'看向别处','looking back':'回头看','looking down':'向下看','looking up':'向上看','smiling':'微笑','smile':'微笑','closed mouth':'闭嘴','open mouth':'张嘴',
 'white background':'白色背景','black background':'黑色背景','simple background':'简洁背景','transparent background':'透明背景','gradient background':'渐变背景','blue sky':'蓝天','cloudy sky':'多云天空','soft shadows':'柔和阴影','hard shadows':'硬边阴影','smooth skin':'光滑皮肤',
 'malformed feet':'脚部畸形','cropped head':'头部被裁切','missing arms':'缺失手臂','extra arm':'多余手臂','missing hand':'缺少手','extra finger':'多余手指','missing finger':'缺少手指',
 'hdr':'高动态范围','cg':'电脑绘图','3d':'三维','2d':'二维','4k':'4K 分辨率','8k':'8K 分辨率','clip':'CLIP 文本编码','raw photo':'原始质感照片','photorealistic':'照片级写实','realistic':'写实','semi realistic':'半写实',
})
# Prefer the hand-reviewed local translations when both dictionaries have an entry.
GLOSSARY={**tag_labels(),**GLOSSARY}
DESCRIPTIVE=r'\b(?:hair|eyes?|bangs|braids?|ponytail|pigtails?|dress|shirt|skirt|pants|shorts|jacket|coat|uniform|sleeves?|stockings?|socks?|boots?|shoes?|gloves?|bikini|swimsuit|ribbons?|hairclip|necklace|choker|breasts?|skin|tail|horns?)\b'
def descriptive_tag(word):
    value=re.sub(r'^\((.+):[+-]?(?:\d*\.?\d+)\)$',r'\1',str(word)).replace('_',' ').strip().lower()
    return value in GLOSSARY or bool(re.search(DESCRIPTIVE,value))
ZH_GLOSSARY={value:key for key,value in GLOSSARY.items()}
PROTECTED_NAMES=set()  # Add names that translation must never change.
TECHNICAL=re.compile(r'\b(?:JPEG|PNG|HDR|CG|RAW|SDXL|LoRA|CLIP|ISO\d+|[248]K|[23]D)\b',re.I)
URL_RE=re.compile(r'https?://[^\s，,]+',re.I)
WORD_FALLBACK={'with':'带有','and':'和','in':'在','on':'在','of':'的','the':'该','a':'一个','an':'一个','wearing':'穿着','red':'红色','black':'黑色','white':'白色','blue':'蓝色','green':'绿色','hair':'头发','eyes':'眼睛','dress':'连衣裙','shirt':'衬衫','skirt':'裙子','background':'背景','lighting':'光照','detailed':'细致的','silk':'丝绸','lace':'蕾丝','warm':'温暖','cool':'冷色调','soft':'柔和','light':'光线','shadow':'阴影','shadows':'阴影','golden':'金色','silver':'银色'}

def protected_set(protected=()):return {str(word).strip() for word in [*protected,*PROTECTED_NAMES] if str(word).strip() and not descriptive_tag(word)}
def protected_pattern(protected):
    words=sorted(protected,key=len,reverse=True)
    return re.compile(r'(?<![A-Za-z0-9])(?:'+ '|'.join(re.escape(word) for word in words)+r')(?![A-Za-z0-9])',re.I) if words else None

def untranslated_latin(text,protected=()):
    pattern=protected_pattern(protected_set(protected))
    if pattern:text=pattern.sub('',text)
    text=URL_RE.sub('',text);text=TECHNICAL.sub('',text)
    return bool(re.search('[A-Za-z]',text))
def acceptable(source,result,protected=()):
    return bool(result.strip()) and not untranslated_latin(result,protected) and (bool(re.search('[\u3400-\u9fff]',result)) or not untranslated_latin(source,protected))
def fallback_words(text):
    for source,target in sorted(GLOSSARY.items(),key=lambda item:len(item[0]),reverse=True):
        if re.fullmatch('[A-Za-z][A-Za-z -]*',source):text=re.sub(r'(?<![A-Za-z])'+re.escape(source)+r'(?![A-Za-z])',lambda _:target,text,flags=re.I)
    return re.sub(r'[A-Za-z]+',lambda match:WORD_FALLBACK.get(match.group().lower(),match.group()),text)

def model_fragments(phrases):
    if not phrases:return {}
    try:tokenizer,model=get_model('en-zh')
    except (OSError,ValueError,RuntimeError,ImportError):return {phrase:fallback_words(phrase) for phrase in phrases}
    plans={};chunks=[]
    for phrase in phrases:
        ids=tokenizer.encode(phrase,add_special_tokens=False)
        pieces=[tokenizer.decode(ids[i:i+128],skip_special_tokens=True) for i in range(0,len(ids),128)] if len(ids)>128 else [phrase]
        plans[phrase]=pieces;chunks.extend(pieces)
    values={}
    unique=list(dict.fromkeys(chunks))
    for offset in range(0,len(unique),12):
        batch=unique[offset:offset+12]
        try:
            tokens=tokenizer(batch,return_tensors='pt',padding=True)
            limit=min(512,max(128,int(tokens['input_ids'].shape[1])*3))
            with torch.inference_mode():outputs=tokenizer.batch_decode(model.generate(**tokens,max_new_tokens=limit,num_beams=1,do_sample=False),skip_special_tokens=True)
            values.update(zip(batch,outputs))
        except (OSError,ValueError,RuntimeError,ImportError):values.update({phrase:phrase for phrase in batch})
    retry=[phrase for phrase in unique if not acceptable(phrase,values.get(phrase,''))]
    for offset in range(0,len(retry),4):
        batch=retry[offset:offset+4]
        try:
            tokens=tokenizer(batch,return_tensors='pt',padding=True)
            limit=min(512,max(128,int(tokens['input_ids'].shape[1])*3))
            with torch.inference_mode():outputs=tokenizer.batch_decode(model.generate(**tokens,max_new_tokens=limit,num_beams=3,do_sample=False),skip_special_tokens=True)
            for phrase,value in zip(batch,outputs):
                if acceptable(phrase,value):values[phrase]=value
        except (OSError,ValueError,RuntimeError,ImportError):pass
    for phrase in unique:
        if not acceptable(phrase,values.get(phrase,'')):values[phrase]=fallback_words(values.get(phrase) or phrase)
    return {phrase:''.join(values.get(part,part) for part in plans[phrase]) for phrase in phrases}

def translate_tag_list(tags,protected):
    names=protected_set(protected);pattern=protected_pattern(names)
    parts_pattern=re.compile('('+ (pattern.pattern+'|' if pattern else '')+URL_RE.pattern+r'|[\u3400-\u9fff]+)',re.I)
    plans=[];unknown=[]
    for tag in tags:
        weight=re.fullmatch(r'\((.+):([+-]?(?:\d*\.?\d+))\)',tag)
        plain=weight.group(1).strip() if weight else tag.strip()
        if plain.casefold() in {name.casefold() for name in names} or not re.search('[A-Za-z]',plain) or URL_RE.fullmatch(plain):plans.append((tag,None));continue
        segments=[]
        for part in parts_pattern.split(plain):
            if not part:continue
            if (pattern and pattern.fullmatch(part)) or URL_RE.fullmatch(part) or not re.search('[A-Za-z]',part):segments.append(('literal',part));continue
            normalized=re.sub(r'\s+',' ',part.replace('_',' ')).strip()
            if not normalized:continue
            direct=GLOSSARY.get(normalized.lower())
            if direct is not None:segments.append(('literal',direct));continue
            key=cache_key('en-zh-tag',normalized.lower())
            cached=cache_get(key)
            if cached is None:
                # Reuse only genuinely translated old entries, never an old unchanged English result.
                old=legacy_cache_key('en-zh-tag',normalized)
                legacy=cache_get(old)
                if legacy is not None and acceptable(normalized,legacy):cached=legacy
            if cached is not None and acceptable(normalized,cached):segments.append(('literal',cached))
            else:segments.append(('pending',normalized));unknown.append(normalized)
        plans.append((segments,weight.group(2) if weight else None))
    values=model_fragments(list(dict.fromkeys(unknown)))
    cache_write([(cache_key('en-zh-tag',phrase.lower()),value) for phrase,value in values.items() if acceptable(phrase,value)])
    result=[]
    for plan,weight in plans:
        if isinstance(plan,str):result.append(plan);continue
        value=''.join(value if kind=='literal' else values.get(value,value) for kind,value in plan)
        result.append('('+value+':'+weight+')' if weight else value)
    return result

def fragment_status(texts,results,protected=()):
    missing=[];preserved=[]
    for index,(source,value) in enumerate(zip(texts,results)):
        if not acceptable(source,value,protected):missing.append(index)
        elif re.search('[A-Za-z]',source) and not untranslated_latin(source,protected):preserved.append(index)
    return {'untranslated':missing,'preserved':preserved}


def translate_fragments(texts, protected=()):
    with LOCK:
        return translate_tag_list(texts, protected)


def translate_tags(text, protected):
    return '，'.join(translate_tag_list([tag.strip() for tag in re.split(r'[,，\n](?![^()]*\))', text) if tag.strip()], protected))


def translate(text, direction='zh-en', protected=()):
    if direction not in {'zh-en', 'en-zh'}:
        raise ValueError('翻译方向无效。')
    key = cache_key(direction, text, protected)
    cached = cache_get(key)
    if cached is not None and (direction!='en-zh' or acceptable(text,cached,protected)):
        return cached
    if direction == 'zh-en' and not re.search('[\u3400-\u9fff]', text):
        return text
    with LOCK:
        cached = cache_get(key)
        if cached is not None and (direction!='en-zh' or acceptable(text,cached,protected)):
            return cached

        def run(segment):
            plain = segment.strip()
            if plain in protected:
                return segment
            if plain in ZH_GLOSSARY:
                return segment.replace(plain, ZH_GLOSSARY[plain], 1)
            parts = re.split(r'([，、；\n])', segment)
            if len(parts) > 1:
                return ''.join(', ' if part in {'，', '、', '；'} else run(part) if re.search('[\u3400-\u9fff]', part) else part for part in parts)
            part_key = cache_key('zh-en-part', segment)
            found = cache_get(part_key)
            if found is not None:
                return found
            tokenizer, model = get_model('zh-en')
            tokens = tokenizer(segment, return_tensors='pt')
            if tokens['input_ids'].shape[1] > 480:
                parts = re.split(r'(?<=[,，。;；])', segment)
                if len(parts) == 1:
                    raise ValueError('这一段文本太长，请用逗号分段后重试。')
                return ' '.join(run(part) for part in parts if part.strip())
            with torch.inference_mode():
                generated = model.generate(**tokens, max_new_tokens=512)
            result = tokenizer.decode(generated[0], skip_special_tokens=True)
            cache_write([(part_key, result)])
            return result

        if direction == 'zh-en':
            pieces = re.split(r'([\u3400-\u9fff][\u3400-\u9fff\s，。！？、；：“”‘’（）《》\u3000-\u303f]*)', text)
            result = ''.join(run(piece) if re.search('[\u3400-\u9fff]', piece) else piece for piece in pieces)
        else:
            result = translate_tags(text, protected)
        if direction!='en-zh' or acceptable(text,result,protected):cache_write([(key, result)])
        return result

